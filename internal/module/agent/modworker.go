package agent

import (
	"context"
	"encoding/json"
	"log"
	"slices"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// The mod re-emit worker (lights v2, spec §7). The mod and the hooks report
// the same turn through two channels with different delays, so a hook emit
// can carry a light the mod has since moved on from. Every mod change (and
// every stream going quiet) marks its sid dirty; a round re-reads the
// projection of each dirty sid's panes' tmux sessions and sends the light
// again — but only when it differs from the last one sent, because the SPA
// marks every idle / waiting / error frame unread.
//
// Locks: modMu is a leaf (nothing is called under it); emitting holds
// neither modMu nor m.mu.

// lightsDigest is every wire field of a light frame that the session's
// representative pane decides: a change of representative with an equal
// status is still a change the SPA must see. Model is not part of it: a
// projection does not know the model (it rides on hook frames only, and the
// SPA keeps the last one), so a worker frame never carries one.
type lightsDigest struct {
	status     string
	background string
	source     string
	dots       string // the subagent refs' identities, in order
	frameID    string // the representative pane's top frame
	agentType  string
	outcome    string
	failure    string // kind and message
	stale      bool   // not the milliseconds, or every round would re-send
	resendBy   int64  // unix nanos; only ever set on a baseline, which then equals no fresh digest (seedBaselineLocked)
}

func lightsDigestOf(p *SessionProjection, n agentpkg.NormalizedEvent) lightsDigest {
	d := lightsDigest{
		status:     n.Status,
		background: n.Background,
		source:     n.Source,
		agentType:  n.AgentType,
		outcome:    n.Outcome,
		stale:      n.StaleMs > 0,
	}
	if n.Failure != nil {
		d.failure = n.Failure.Kind + "\x00" + n.Failure.Message
	}
	if p != nil && p.TopFrame != nil {
		d.frameID = p.TopFrame.FrameID
	}
	// Every wire field of every ref, in the order the overlay decided: the
	// SPA draws delegating, the type and the start time too.
	dots, _ := json.Marshal(n.Subagents)
	d.dots = string(dots)
	return d
}

// recordEmittedLights remembers what was just put on the wire for session,
// so the worker compares against it. Hook, probe and sweep emits call it
// after they emit (they still emit every time; this only keeps the baseline
// right). A clear frame forgets the session. Takes m.mu.
func (m *Module) recordEmittedLights(session string, p *SessionProjection, n agentpkg.NormalizedEvent) {
	if session == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if n.Status == string(agentpkg.StatusClear) || p == nil || p.TopFrame == nil {
		delete(m.lastEmittedLights, session)
		return
	}
	m.lastEmittedLights[session] = lightsDigestOf(p, n)
}

// runModRound is one worker round: send the lights a snapshot left owed
// (resendOwedLights), then consume the dirty sids (plus the sids
// whose stream stopped or started driving the light since the last round)
// and re-emit each affected tmux session. It holds no lock across the
// emits. now is the round's clock.
func (m *Module) runModRound(now time.Time) {
	m.resendOwedLights(now)
	dirty := m.takeModDirty(now)
	if len(dirty) == 0 || m.frames == nil {
		return
	}
	sids := make([]string, 0, len(dirty))
	for sid := range dirty {
		sids = append(sids, sid)
	}
	slices.Sort(sids)

	// redirty puts a sid back for the next round: its panes could not be
	// resolved or its projection could not be read (tmux stuck), nothing was
	// sent and the baseline is untouched.
	redirty := func(sid, why string) {
		m.modMu.Lock()
		if _, ok := m.modDirty[sid]; !ok {
			m.markDirtyLocked(sid, why)
		}
		m.modMu.Unlock()
	}

	// Roots first, then the pane listing: a root created in between is then
	// never missing from a listing taken after it.
	rootsBySID := make(map[string][]string, len(sids))
	for _, sid := range sids {
		roots, err := m.frames.ListRootsBySessionID(sid)
		if err != nil {
			continue
		}
		for _, f := range roots {
			rootsBySID[sid] = append(rootsBySID[sid], f.PaneID)
		}
	}

	// Pane -> session names come from one bounded batch call (a per-pane
	// lookup has no deadline and would hang the worker, and its shutdown, on a
	// stuck tmux). A timed-out call retries every sid next round.
	snap, err := m.takePaneSnapshot()
	if err != nil {
		for _, sid := range sids {
			redirty(sid, dirty[sid])
		}
		return
	}
	nameOf := m.paneNameFunc(snap)

	type target struct{ sid, session, why string }
	var targets []target
	seen := make(map[string]bool)
	for _, sid := range sids {
		for _, paneID := range rootsBySID[sid] {
			name := nameOf(paneID)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			targets = append(targets, target{sid, name, dirty[sid]})
		}
	}
	if snap.expired() {
		// A name lookup ran out of time: sids whose pane was cut off are not "unnamed", they are unread. Take nothing from
		// this round; every sid comes back next round (#2039).
		for _, sid := range sids {
			redirty(sid, dirty[sid])
		}
		return
	}
	for _, t := range targets {
		if m.emitSessionState(t.session, "mod", map[string]any{"mod_event": t.why}) {
			redirty(t.sid, t.why)
		}
	}
}

// takeModDirty swaps out the dirty set and adds the sids whose stream went
// live or stale since the previous round (a quiet stream emits no event, yet
// its pane falls back to the hook status). It also runs the stream eviction
// the subscriber only does on a new stream's first event.
func (m *Module) takeModDirty(now time.Time) map[string]string {
	m.modMu.Lock()
	defer m.modMu.Unlock()
	m.evictModStreamsLocked(now)
	dirty := m.modDirty
	m.modDirty = make(map[string]string)
	m.expireHookEdgesLocked(now, dirty)
	if m.modLiveSeen == nil {
		m.modLiveSeen = make(map[string]bool)
	}
	for sid, id := range m.modBySID {
		st := m.modStreams[id]
		live := st != nil && st.SID == sid && st.Live(now)
		if m.modLiveSeen[sid] != live {
			why := modEventStale
			if live {
				why = modEventLive
			}
			if _, ok := dirty[sid]; !ok {
				dirty[sid] = why
			}
		}
		m.modLiveSeen[sid] = live
	}
	for sid, wasLive := range m.modLiveSeen {
		if _, ok := m.modBySID[sid]; ok {
			continue
		}
		if wasLive {
			if _, ok := dirty[sid]; !ok {
				dirty[sid] = modEventStale
			}
		}
		delete(m.modLiveSeen, sid)
	}
	return dirty
}

// emitSessionState re-sends sessionName's light when it is not the one
// already on the wire. It never invents a clear: a session with no frame
// (the hook SessionEnd or the sweep owns that) is left alone.
//
// The whole read-compare-send runs in the emit slot, so a hook emit cannot go
// out between the projection read and the send: the worker never sends a
// projection older than the baseline it compares with, and a round that
// finds nothing new spends no sequence number. The session code is resolved
// before the slot is entered; the baseline is taken with m.mu inside it.
//
// retry is true when the projection could not be read: nothing was sent, the
// baseline is untouched, and the caller should try the session again later.
func (m *Module) emitSessionState(sessionName, rawEvent string, detail map[string]any) (retry bool) {
	if m.core == nil || m.core.Events == nil {
		return false
	}
	code := m.resolveSessionCode(sessionName)
	if code == "" {
		return false
	}
	return m.emitCodeState(code, sessionName, rawEvent, detail)
}

// emitCodeState is emitSessionState with the session code in hand.
func (m *Module) emitCodeState(code, sessionName, rawEvent string, detail map[string]any) (retry bool) {
	m.emitSessionWith(kindWorker, code, sessionName, func(p *SessionProjection, readErr error) (agentpkg.NormalizedEvent, bool) {
		if readErr != nil {
			log.Printf("[agent] emit slot: projection of %q: %v", sessionName, readErr)
			retry = true
			return agentpkg.NormalizedEvent{}, false
		}
		if p == nil || p.TopFrame == nil || p.EffectiveStatus() == agentpkg.StatusClear {
			return agentpkg.NormalizedEvent{}, false
		}
		n := buildProjectionNormalized(p, p.TopFrame.AgentType, rawEvent, time.Now().UnixNano(), agentpkg.DeriveResult{Detail: detail})
		d := lightsDigestOf(p, n)
		m.mu.Lock()
		prev, ok := m.lastEmittedLights[sessionName]
		m.mu.Unlock()
		if ok && prev == d && !p.NameMoved { // moved: that baseline is another session's
			return agentpkg.NormalizedEvent{}, false
		}
		return n, true
	})
	return retry
}

// startModWorker launches the worker and returns once it is in its loop, so
// the caller can turn the overlay on knowing every change from then on will
// be picked up.
func (m *Module) startModWorker() {
	if m.modWorkerCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	ready := make(chan struct{})
	m.modWorkerCancel, m.modWorkerDone = cancel, done
	tick := m.modTick
	if tick <= 0 {
		tick = modTickDefault
	}
	go func() {
		defer close(done)
		if hook := m.modWorkerStartHook; hook != nil {
			hook()
		}
		t := time.NewTicker(tick)
		defer t.Stop()
		close(ready)
		for {
			select {
			case <-ctx.Done():
				return
			case <-m.modKick:
			case <-t.C:
			}
			m.runModRound(m.modClock())
		}
	}()
	<-ready
}

// stopModWorker cancels the worker and waits for it. Safe to call when no
// worker runs.
func (m *Module) stopModWorker() {
	if m.modWorkerCancel == nil {
		return
	}
	m.modWorkerCancel()
	<-m.modWorkerDone
	m.modWorkerCancel = nil
}
