package session

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/tmux"
	"github.com/wake/purdex/internal/tmux/control"
)

// watcherState tracks the NORMAL / TMUX_DOWN state machine.
type watcherState struct {
	mu            sync.RWMutex
	tmuxAlive     bool
	lastHash      string
	lastBroadcast time.Time // debounce: tracks last broadcastSessions call time
	trailing      bool      // a re-read is scheduled for the end of the debounce window (control connection only)

	// Global tmux hooks live in the server's memory, so a daemon that
	// started without a server never had them and a new server drops them
	// (#1473 spec D3). hooksOK says they are known to be on the current
	// server; hooksInstance is the tmux instance they were installed on
	// ("" if unknown). hooksFailing and hooksLastErr throttle the failure
	// log to one line per streak and per distinct error text.
	// hooksDisabled is the operator's manual remove: the watcher leaves the
	// hooks alone until a manual install (spec D3.1).
	hooksOK       bool
	hooksInstance string
	hooksFailing  bool
	hooksLastErr  string
	hooksDisabled bool

	ctlReady   bool
	waitCancel context.CancelFunc

	// broken is the last probe's "tmux cannot be used" (ServerBroken), the
	// only state reported as `tmux: unavailable`; a missing server is
	// reported as ok since creating a session starts one (#1108, #1474
	// spec D2). Guarded by statusMu, not mu: a change and its broadcast,
	// and a new subscriber's read and queue, run under statusMu so a
	// subscriber never ends on a value older than the last broadcast (D3).
	statusMu sync.Mutex
	broken   bool
}

func (ws *watcherState) getTmuxAlive() bool {
	ws.mu.RLock()
	defer ws.mu.RUnlock()
	return ws.tmuxAlive
}

func (ws *watcherState) setTmuxAlive(v bool) (changed bool) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	changed = ws.tmuxAlive != v
	ws.tmuxAlive = v
	return
}

// updateHash compares and updates the hash, returns true if changed.
func (ws *watcherState) updateHash(newHash string) bool {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if newHash == ws.lastHash {
		return false
	}
	ws.lastHash = newHash
	return true
}

// setHooksInstalled records the outcome (err) of an install attempt on
// instance. It reports whether the failure is worth logging: it opens a
// failure streak or its text differs from the previous failure's (spec
// D3.1) — false for a success or a repeat of the same failure.
func (ws *watcherState) setHooksInstalled(err error, instance string) (logFailure bool) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.hooksOK = err == nil
	if err == nil {
		ws.hooksInstance = instance
		ws.hooksFailing = false
		ws.hooksLastErr = ""
		return false
	}
	msg := err.Error()
	logFailure = !ws.hooksFailing || msg != ws.hooksLastErr
	ws.hooksFailing = true
	ws.hooksLastErr = msg
	return logFailure
}

// hooksCurrent reports whether the hooks need no (re)install for instance: a
// known-good install on the same server, or the operator disabled them. An
// empty instance proves nothing about a restart, so it never forces a
// reinstall on its own.
func (ws *watcherState) hooksCurrent(instance string) bool {
	ws.mu.RLock()
	defer ws.mu.RUnlock()
	if ws.hooksDisabled {
		return true
	}
	return ws.hooksOK && (instance == "" || instance == ws.hooksInstance)
}

// setHooksDisabled records a manual remove (true) or install (false). A
// removed hook is no longer known to be on the server.
func (ws *watcherState) setHooksDisabled(v bool) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.hooksDisabled = v
	if v {
		ws.hooksOK = false
	}
}

func (ws *watcherState) clearHooksOK() {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.hooksOK = false
}

// ensureHooks installs the session hooks unless they are already known to be
// on the server identified by instance (spec D3). installTmuxHooks sets all
// three every time (set-hook -g overwrites), so a retry also repairs a
// partial install. The set-hook subprocesses run under hooksMu, outside the
// state lock; the state is checked again once hooksMu is held, since Stop or
// another install may have run while this one waited (spec D3.1).
func (m *SessionModule) ensureHooks(instance string) {
	if m.wstate.hooksCurrent(instance) {
		return
	}
	m.hooksMu.Lock()
	defer m.hooksMu.Unlock()
	if m.hooksStopped || m.wstate.hooksCurrent(instance) {
		return
	}
	err := m.installTmuxHooks()
	if m.wstate.setHooksInstalled(err, instance) {
		log.Printf("session: install tmux hooks: %v (retrying every tick)", err)
	}
}

// TmuxAlive returns the cached tmux status (thread-safe).
func (m *SessionModule) TmuxAlive() bool {
	return m.wstate.getTmuxAlive()
}

// checkAndBroadcast performs one tick of the watcher state machine.
func (m *SessionModule) checkAndBroadcast() {
	if m.wstate.getTmuxAlive() {
		m.tickNormal()
	} else {
		m.tickTmuxDown()
	}
}

func (m *SessionModule) tickNormal() {
	// Versioned even when nothing is broadcast: the list pushed below must
	// carry the seq of the very read that produced it (spec §3.3 rule 5).
	ctx, cancel := m.listReadContext()
	v, err := m.versionedList(ctx)
	cancel()
	if err != nil {
		log.Printf("session: watcher list error: %v", err)
		return
	}
	sessions := v.Sessions

	if len(sessions) == 0 {
		state := m.tmux.ServerState()
		m.recordServerState(state)
		if state != tmux.ServerUp {
			// The hooks go with the server; the next one needs them anew.
			// Internally down whether absent or broken; only broken was
			// reported (spec D2).
			m.wstate.clearHooksOK()
			m.wstate.setTmuxAlive(false)
			m.applyWaitForGate()
			return
		}
	}

	// Retries a failed install every tick, and reinstalls when the payload
	// shows a server restart the down/alive edge never saw (spec D3).
	instance := payloadInstance(sessions)
	m.ensureHooks(instance)

	// The hash covers (instance, sessions) only, so a new seq alone never
	// triggers a broadcast.
	hash := hashSessions(instance, sessions)
	if m.wstate.updateHash(hash) {
		// Hash changed = session list mutated (possibly by external tmux
		// commands that bypass the HTTP handlers' invalidation). Bust the
		// name cache before broadcasting so the next LookupCodeByName
		// refreshes from tmux; same for the plain GET list cache.
		m.invalidateNameCache()
		m.invalidateListCache()
		if m.core.Events.HasSubscribers() {
			m.core.Events.BroadcastEvent(v.hostEvent())
		}
	}
}

func (m *SessionModule) tickTmuxDown() {
	state := m.tmux.ServerState()
	// Broken → Absent broadcasts ok here, without the server coming up
	// (spec D2).
	m.recordServerState(state)
	if state == tmux.ServerUp {
		m.markServerUp()
	}
}

// markServerUp takes the watcher up and recovers — hooks, wait-for, a
// sessions push — for the one caller whose flip does it; any other caller
// (a concurrent tick or create) returns at once (#1474 spec D4). The caller
// knows a server answers, so tmux is usable too.
//
// Lifecycle (spec D4, PR review A4 and re-review P1): the whole run holds
// lifeMu.RLock, and Stop takes lifeMu.Lock after cancelling runCtx, so Stop
// returns only once an in-flight recovery has ended, and a recovery that
// gets the lock after Stop began sees it. Under the lock, "not stopping"
// is checked right before the first state change and again after the hook
// install (which can block for as long as tmux does), so nothing is
// changed or announced once shutdown began.
func (m *SessionModule) markServerUp() {
	m.lifeMu.RLock()
	defer m.lifeMu.RUnlock()
	if m.recoveryHook != nil {
		m.recoveryHook()
	}
	if m.stopping() {
		return
	}
	if !m.wstate.setTmuxAlive(true) {
		return
	}
	m.recordServerState(tmux.ServerUp)
	// A server that just appeared has no hooks, whatever an earlier
	// install said. A failure here is retried by tickNormal and never
	// skips the recovery below (#1473 spec D3).
	m.wstate.clearHooksOK()
	m.ensureHooks("")
	if m.stopping() {
		return
	}
	m.kickCtl()
	m.applyWaitForGate()
	m.broadcastSessions()
}

// stopping reports whether Stop has begun. Stop cancels runCtx first,
// before it waits for hooksMu (an install may hold it), so that is the
// earliest signal; hooksStopped covers a module that was never started
// (no runCtx) but was stopped.
func (m *SessionModule) stopping() bool {
	if m.runCtx != nil && m.runCtx.Err() != nil {
		return true
	}
	m.hooksMu.Lock()
	defer m.hooksMu.Unlock()
	return m.hooksStopped
}

// recordServerState records a probe's result and broadcasts the reported
// `tmux` value when it changes (spec D2). The internal up/down (tmuxAlive)
// is the caller's business: an Up → Absent edge takes the watcher down but
// reports nothing, since the value stays ok.
func (m *SessionModule) recordServerState(s tmux.ServerState) {
	broken := s == tmux.ServerBroken
	m.wstate.statusMu.Lock()
	defer m.wstate.statusMu.Unlock()
	if m.wstate.broken == broken {
		return
	}
	m.wstate.broken = broken
	m.broadcastTmuxStatus(reportedTmuxValue(broken))
}

func reportedTmuxValue(broken bool) string {
	if broken {
		return "unavailable"
	}
	return "ok"
}

// sendTmuxStatus queues the current reported value for one new subscriber:
// the value only goes out on a change, so a client connecting to a daemon
// already down would otherwise never learn it (#1474 §2, spec D3). Under
// statusMu, so it and any concurrent change reach the subscriber in the
// order they happened (Events adds the subscriber before this runs).
func (m *SessionModule) sendTmuxStatus(sub *core.EventSubscriber) {
	m.wstate.statusMu.Lock()
	defer m.wstate.statusMu.Unlock()
	data, err := json.Marshal(core.HostEvent{Type: "tmux", Value: reportedTmuxValue(m.wstate.broken)})
	if err != nil {
		return
	}
	sub.TrySend(data)
}

func (m *SessionModule) broadcastTmuxStatus(value string) {
	if m.core.Events.HasSubscribers() {
		m.core.Events.Broadcast("", "tmux", value)
	}
}

func (m *SessionModule) broadcastSessions() {
	// Goroutine A's wait-for unblocks here whenever tmux signals a
	// session/window/pane change — including external `tmux rename-session`
	// that bypasses the HTTP handlers' explicit invalidation. Bust the name
	// cache up front so stale name→code mappings can't survive the 1s TTL,
	// and the plain GET list cache with it.
	m.invalidateNameCache()
	m.invalidateListCache()

	if !m.core.Events.HasSubscribers() {
		return
	}

	// Debounce: skip if last broadcast was within 500ms to prevent duplicate
	// broadcasts when goroutine A (wait-for) and goroutine B (5s ticker) fire
	// nearly simultaneously.
	m.wstate.mu.Lock()
	if since := time.Since(m.wstate.lastBroadcast); since < 500*time.Millisecond {
		// While the control connection is Ready there is no wait-for and the ticker is 30s: re-read once when the
		// window ends so a change dropped here is not left for the reconcile. Otherwise, behaviour is unchanged.
		if m.wstate.ctlReady && !m.wstate.trailing {
			m.wstate.trailing = true
			time.AfterFunc(500*time.Millisecond-since, m.trailingBroadcast)
		}
		m.wstate.mu.Unlock()
		return
	}
	m.wstate.lastBroadcast = time.Now()
	m.wstate.mu.Unlock()

	ctx, cancel := m.listReadContext()
	v, err := m.versionedList(ctx)
	cancel()
	if err != nil {
		log.Printf("session: broadcast list error: %v", err)
		return
	}
	m.core.Events.BroadcastEvent(v.hostEvent())
}

func (m *SessionModule) trailingBroadcast() {
	m.wstate.mu.Lock()
	m.wstate.trailing = false
	m.wstate.mu.Unlock()
	if !m.stopping() {
		m.broadcastSessions()
	}
}

// tmuxWaitFor is `tmux wait-for` on the channel the session hooks signal; Run returns after the child is reaped, also
// when the cancel killed it (#2137).
func tmuxWaitFor(ctx context.Context) error {
	return execstat.CommandContext(ctx, "session.wait-for", "tmux", "wait-for", waitForChannel).Run()
}

func (m *SessionModule) watchSessions(ctx context.Context) {
	m.waitForGate = make(chan bool, 1)
	m.tickReset = make(chan time.Duration, 1)

	// Goroutine A: tmux wait-for loop with pause/resume gate
	m.watchWG.Add(2)
	if m.ctl != nil {
		m.watchWG.Add(1)
		go m.watchControl(ctx)
	}
	go func() {
		defer m.watchWG.Done()
		active := m.wstate.gateOpen()
		for {
			if !active {
				select {
				case <-ctx.Done():
					return
				case active = <-m.waitForGate:
					continue
				}
			}

			// A child ctx so Ready can stop a wait-for that is already blocking.
			callCtx, cancelCall := context.WithCancel(ctx)
			var err error
			if m.wstate.setWaitCancel(cancelCall) {
				err = m.waitForFn(callCtx)
			}
			byGate := callCtx.Err() != nil
			m.wstate.clearWaitCancel()
			cancelCall()
			if m.afterWaitForRun != nil {
				m.afterWaitForRun()
			}

			if ctx.Err() != nil {
				return
			}
			if byGate {
				// Cancelled by the gate (or never started): not an error, no retry, no broadcast.
				select {
				case <-m.waitForGate:
				default:
				}
				active = m.wstate.gateOpen()
				continue
			}

			if err != nil {
				select {
				case v := <-m.waitForGate:
					active = v
					continue
				default:
				}
				log.Printf("session: wait-for error: %v, retrying in 1s", err)
				select {
				case <-ctx.Done():
					return
				case <-time.After(1 * time.Second):
				case v := <-m.waitForGate:
					active = v
				}
				continue
			}

			m.broadcastSessions()
		}
	}()

	// Goroutine B: polling fallback with 5s ticker
	go func() {
		defer m.watchWG.Done()
		ticker := time.NewTicker(m.pollInterval(false))
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case d := <-m.tickReset:
				ticker.Reset(d)
			case <-ticker.C:
				m.checkAndBroadcast()
			}
		}
	}()
}

func (m *SessionModule) notifyWaitFor(active bool) {
	// Drain any pending signal to ensure the new one is delivered
	select {
	case <-m.waitForGate:
	default:
	}
	select {
	case m.waitForGate <- active:
	default:
	}
}

// payloadInstance returns the generation already stamped on the payload that is
// about to be hashed and broadcast. Taking it from the payload rather than
// re-probing keeps hash and broadcast in lockstep (a fresh probe could return a
// third value that matches neither) and costs no extra tmux subprocess. With
// zero sessions there is no generation to report and nothing to protect — every
// pane is already marked dead by the code-absence rule (spec §4.6).
func payloadInstance(sessions []SessionInfo) string {
	if len(sessions) == 0 {
		return ""
	}
	return sessions[0].TmuxInstance
}

// hashSessions folds the tmux server identity into the change signal. Hashing
// the list alone would miss a tmux restart that recreates a byte-identical
// session list between two ticks, and no broadcast would ever tell the SPA the
// generation moved (spec §4.6). "" (probe failure) is hashed like any other
// value: the next successful tick changes the hash again, so it self-heals.
func hashSessions(tmuxInstance string, sessions []SessionInfo) string {
	data, _ := json.Marshal(struct {
		Instance string        `json:"i"`
		Sessions []SessionInfo `json:"s"`
	}{tmuxInstance, sessions})
	h := sha256.Sum256(data)
	return fmt.Sprintf("%x", h[:8])
}

func mustMarshal(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(data)
}

func (ws *watcherState) setCtlReady(v bool) { ws.mu.Lock(); ws.ctlReady = v; ws.mu.Unlock() }

// gateOpen is whether the `tmux wait-for` loop should run: tmux is up and the control connection is not covering for it.
func (ws *watcherState) gateOpen() bool {
	ws.mu.RLock()
	defer ws.mu.RUnlock()
	return ws.tmuxAlive && !ws.ctlReady
}

// setWaitCancel records the cancel of the wait-for call about to block; false means the gate is already shut for
// Ready, so the caller must not block at all.
func (ws *watcherState) setWaitCancel(c context.CancelFunc) bool {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.waitCancel = c
	return !ws.ctlReady
}

func (ws *watcherState) clearWaitCancel() {
	ws.mu.Lock()
	ws.waitCancel = nil
	ws.mu.Unlock()
}

// applyWaitForGate is the only place that decides the wait-for gate: open iff tmuxAlive && !ctlReady, computed and sent
// under one lock so a late caller can never overwrite a newer decision. Ready also kills a wait-for already blocking.
func (m *SessionModule) applyWaitForGate() {
	ws := &m.wstate
	ws.mu.Lock()
	defer ws.mu.Unlock()
	open := ws.tmuxAlive && !ws.ctlReady
	if ws.ctlReady && ws.waitCancel != nil {
		ws.waitCancel()
	}
	m.notifyWaitFor(open)
}

// kickCtl asks the control connection to reconnect now (a server just appeared or was created).
func (m *SessionModule) kickCtl() {
	if m.ctl != nil {
		m.ctl.Kick()
	}
}

func (m *SessionModule) pollInterval(ready bool) time.Duration {
	switch {
	case ready && m.pollSlow > 0:
		return m.pollSlow
	case ready:
		return 30 * time.Second
	case m.pollFast > 0:
		return m.pollFast
	}
	return 5 * time.Second
}

// resetTicker tells goroutine B to switch interval; the latest request wins.
func (m *SessionModule) resetTicker(d time.Duration) {
	select {
	case <-m.tickReset:
	default:
	}
	select {
	case m.tickReset <- d:
	default:
	}
}

// topoFormat is the `topo` subscription: it names every variable ListSessionsDetailed reads (TestTopoFormatCoversDetailFormat),
// so a change to any of them makes tmux push %subscription-changed.
const topoFormat = "#{S:#{session_id}:#{session_name}:#{session_created}:#{session_path}:" + control.OwnerFlagFormat + ":#{pid}:#{start_time}" +
	"[#{W:#{window_id}:#{window_name}(#{P:#{pane_id}:#{pane_title}:#{pane_current_command}})}]}"

// watchControl is goroutine C. Notifications are only a "something changed, re-read" signal: nothing they carry
// (Args, Value) is ever used as data, since a pane can print lines that look like notifications.
func (m *SessionModule) watchControl(ctx context.Context) {
	defer m.watchWG.Done()
	ch, cancel := m.ctl.Notifications()
	defer cancel()
	m.ctl.Subscribe("topo", topoFormat)
	for {
		select {
		case <-ctx.Done():
			return
		case n, ok := <-ch:
			if !ok {
				return
			}
			m.onControlNotification(n)
		}
	}
}

func (m *SessionModule) onControlNotification(n control.Notification) {
	switch n.Name {
	case "ready":
		// Only a Ready connection pauses wait-for. A "ready" can also stand in for lost notifications, a lost "down"
		// among them, so one seen while not Ready reopens the gate rather than leaving it as it was.
		ready := m.ctl.State() == control.Ready
		m.wstate.setCtlReady(ready)
		m.applyWaitForGate()
		m.resetTicker(m.pollInterval(ready))
		m.broadcastSessions()
	case "down":
		m.wstate.setCtlReady(false)
		m.applyWaitForGate()
		m.resetTicker(m.pollInterval(false))
	case "sessions-changed", "session-renamed", "unlinked-window-add", "unlinked-window-close",
		"unlinked-window-renamed", "session-window-changed":
		m.broadcastSessions()
	case "subscription-changed":
		if len(n.Args) > 0 && n.Args[0] == "topo" {
			m.broadcastSessions()
		}
	}
}
