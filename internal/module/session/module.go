package session

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
	"github.com/wake/purdex/internal/tmux/control"
)

// controlEvents is the part of *control.Conn the watcher uses; nil when the executor has no control connection.
type controlEvents interface {
	State() control.State
	Notifications() (<-chan control.Notification, func())
	Subscribe(name, format string)
	Kick()
}

const listCacheTTL = time.Second

// listReadTimeout is the one deadline covering a whole session-list read —
// tmux list-sessions, every session's pane metadata, the tmux-instance probe
// and the meta-DB reads (#1293 §3.3). A read that exceeds it is killed and
// the list call fails; it never returns a partial list.
const listReadTimeout = 5 * time.Second

// ListReadTimeout is listReadTimeout for callers outside this package that
// deliberately open their own detached read budget instead of following a
// request (the agent hook handler, which must finish an event even if its
// sender hangs up). The read itself stays capped by the session module.
const ListReadTimeout = listReadTimeout

// SessionModule manages tmux sessions, meta cache, and HTTP API.
type SessionModule struct {
	meta            *store.MetaStore
	tmux            tmux.Executor
	core            *core.Core
	shellHomeReader func(pid string) (string, error)
	// tmuxInstanceFn reads the tmux server identity; swapped in tests.
	tmuxInstanceFn func(context.Context) string
	// waitForFn blocks until a tmux hook signals waitForChannel or ctx ends (tmuxWaitFor); swapped in tests.
	waitForFn func(context.Context) error
	// branches caches cwd -> git branch; resolved in the background only.
	branches *branchCache
	// shellProbe runs the command-word probe (spec §4.4). A field, not a
	// package global, so a test can prove a rejected token never reached a
	// shell without mutating shared state.
	shellProbe shellProbeFunc
	// passwdShell is the third rung of the probe's shell ladder. It takes a
	// context because on darwin it shells out to `dscl`, and that read is on
	// the resolve-command deadline like everything else on the path.
	passwdShell func(ctx context.Context) string
	cancelWatch context.CancelFunc
	// watchWG counts the watcher goroutines (the tmux wait-for loop and the 5 s ticker): Stop joins them, so the
	// `tmux wait-for` child killed by the cancel is REAPED before the daemon execs itself in place (#2137).
	// afterWaitForRun is a test seam called right after the wait-for child returned.
	watchWG         sync.WaitGroup
	afterWaitForRun func()
	wstate          watcherState
	waitForGate     chan bool
	// ctl is the control connection's event source (nil = the pre-control watcher, unchanged).
	ctl controlEvents
	// pollFast and pollSlow are the reconcile ticker intervals (0 = 5s and 30s); the slow one applies while the control connection is Ready.
	pollFast, pollSlow time.Duration
	tickReset          chan time.Duration

	// hooksMu serialises every tmux hook mutation — the watcher's
	// ensureHooks, Stop's remove and the manual setup API — with the
	// set-hook subprocesses run under it (never under wstate.mu).
	// hooksStopped, set by Stop under hooksMu, makes any later ensureHooks
	// a no-op so no hook is reinstalled after Stop returns (#1473 D3.1).
	hooksMu      sync.Mutex
	hooksStopped bool

	// lifeMu makes a watcher recovery and Stop mutually exclusive:
	// markServerUp holds RLock for its whole run, Stop holds Lock (after
	// cancelling runCtx) while it marks the module stopped and removes the
	// hooks, so no recovery changes state or announces anything after Stop
	// returns (#1474 spec D4). Nothing else takes it.
	//
	// Lock order: lifeMu → hooksMu → wstate.mu (ensureHooks takes hooksMu
	// under markServerUp's RLock; Stop takes lifeMu, then hooksMu).
	lifeMu sync.RWMutex

	// recoveryHook, when set (tests only), runs inside markServerUp once it
	// holds lifeMu and before it checks for Stop or changes any state — the
	// seam for "Stop begins while a recovery is in flight".
	recoveryHook func()

	// createMu serializes handleCreate's HasSession→NewSession→SetMeta
	// critical section so two concurrent POSTs with the same name can't
	// both slip past the duplicate check. See #61. A ctxMutex so a caller
	// that gives up while waiting for it returns at once (#1293).
	createMu ctxMutex

	// listCache debounces rapid ListSessions calls (1s TTL). See #128.
	// listCacheSlot serializes refills (one tmux read at a time) and, being
	// an abandonable slot, lets a waiting request give up when its context
	// ends (#1293). listCacheMu guards only the cached data and is never
	// held across a tmux read, so invalidateListCache never waits on one;
	// listCacheGen lets it win over a refill already in flight.
	listCacheSlot slot
	listCacheMu   sync.Mutex
	listCacheData []SessionInfo
	listCacheAt   time.Time
	listCacheGen  uint64

	// nameCache backs LookupCodeByName: a name→code map plus a TTL stamp.
	// Separate from listCache because the lookup fast path runs only one
	// tmux subprocess (list-sessions) — no meta merge, no per-session
	// metadata fan-out — and is hit on the hook hot path (#?).
	nameCacheMu   sync.Mutex
	nameCacheData map[string]string
	nameCacheAt   time.Time

	// Versioned session lists (spec 2026-09-23 §3.3, versioned.go). epoch
	// identifies this process's counter; snapSlot (a one-holder slot a
	// waiter can abandon, #1293) serializes the tmux read together with seq
	// assignment, and guards snapSeq and epoch (it rotates at maxSeq).
	snapSlot slot
	snapSeq  uint64
	epoch    string

	// listTimeout overrides listReadTimeout (tests only; 0 = the constant).
	listTimeout time.Duration

	// Subscribe-snapshot recovery (#1293): a failed snapshot is retried in
	// the background after each of snapshotRetryDelays (nil = the default
	// schedule), each try with a fresh read budget; snapshotRetriesLive
	// counts retry goroutines still running. runCtx ends at Stop.
	snapshotRetryDelays []time.Duration
	snapshotRetriesLive atomic.Int32
	runCtx              context.Context

	// claims is the launch panel's one-launch-at-a-time table (launch_claim.go).
	claims *launchClaims

	// POST /api/sessions/launches: a lock per id, the wait's poll interval and limit (0 = the defaults), the title store (nil = none).
	launchLocks  keyedMutex
	launchPoll   time.Duration
	launchWait   time.Duration
	launchTitles LaunchTitleSetter
}

// defaultSnapshotRetryDelays is the wait before each subscribe-snapshot
// retry: three more tries over ~7s (plus their read budgets), then the
// connection is closed so the client reconnects.
var defaultSnapshotRetryDelays = []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}

// readTimeout is the session-list budget: listReadTimeout unless a test
// shortened it.
func (m *SessionModule) readTimeout() time.Duration {
	if m.listTimeout > 0 {
		return m.listTimeout
	}
	return listReadTimeout
}

// listReadContext is the context for a session-list read by a caller with no
// context of its own (the WS subscribe snapshot, the wait-for and ticker
// pushes): one fresh listReadTimeout budget, covering both the wait for the
// versioned-read slot and the read.
func (m *SessionModule) listReadContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), m.readTimeout())
}

// NewSessionModule creates a SessionModule with the given MetaStore.
func NewSessionModule(meta *store.MetaStore) *SessionModule {
	return &SessionModule{
		meta:            meta,
		shellHomeReader: readShellHomeFromProc,
		tmuxInstanceFn:  config.GetTmuxInstanceContext,
		waitForFn:       tmuxWaitFor,
		branches:        newGitBranchCache(),
		shellProbe:      runShellProbe,
		passwdShell:     passwdShellForCurrentUser,
		epoch:           newEpoch(),
		snapSlot:        newSlot(),
		listCacheSlot:   newSlot(),
		claims:          newLaunchClaims(),
	}
}

// Status is what the daemon reports for the module (the sessions.launches.v1 capability follows `ready`).
func (m *SessionModule) Status() map[string]any {
	return map[string]any{"ready": m.core != nil}
}

func (m *SessionModule) Name() string           { return "session" }
func (m *SessionModule) Dependencies() []string { return nil }

func (m *SessionModule) Init(c *core.Core) error {
	m.core = c
	m.tmux = c.Tmux
	// A nil *Conn must not become a non-nil interface.
	if s, ok := c.Tmux.(interface{ Control() *control.Conn }); ok {
		if conn := s.Control(); conn != nil {
			m.ctl = conn
		}
	}
	c.Registry.Register(RegistryKey, SessionProvider(m))
	// One handoff lock instance for the daemon (HandoffLocksKey): the nex
	// module depends on "session", so it exists before its Init reads it.
	c.Registry.Register(HandoffLocksKey, NewHandoffLocks())
	return nil
}

func (m *SessionModule) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/sessions", m.handleList)
	mux.HandleFunc("GET /api/sessions/{code}", m.handleGet)
	mux.HandleFunc("GET /api/sessions/{code}/home", m.handleSessionHome)
	mux.HandleFunc("GET /api/sessions/{code}/cwd", m.handleSessionCwd)
	mux.HandleFunc("POST /api/sessions", m.handleCreate)
	mux.HandleFunc("PATCH /api/sessions/{code}", m.handleRename)
	mux.HandleFunc("DELETE /api/sessions/{code}", m.handleDelete)
	mux.HandleFunc("POST /api/sessions/{code}/send-keys", m.handleSendKeys)
	mux.HandleFunc("GET /api/sessions/{code}/launch-plan", m.handleLaunchPlan)
	mux.HandleFunc("POST /api/sessions/{code}/launch", m.handleLaunch)
	mux.HandleFunc("POST /api/sessions/launches", m.handleLaunches)
	mux.HandleFunc("/ws/terminal/{code}", m.handleTerminalWS)
	mux.HandleFunc("POST /api/shell/resolve-command", m.handleShellResolveCommand)
	mux.HandleFunc("GET /api/hooks/tmux/status", m.handleTmuxHookStatus)
	mux.HandleFunc("POST /api/hooks/tmux/setup", m.handleTmuxHookSetup)
}

func (m *SessionModule) Start(ctx context.Context) error {
	// Step timings (#1767): observation only.
	st := core.NewStepTimer(nil)
	var resetErr error
	st.Run("resetStaleModes", func() { resetErr = m.meta.ResetStaleModes() })
	if resetErr != nil {
		return resetErr
	}

	// Install tmux hooks (log warning on error, don't fail startup). The
	// outcome seeds the watcher, which retries a failed install once a
	// server is up (#1473 spec D3).
	var err error
	st.Run("installTmuxHooks", func() {
		m.hooksMu.Lock()
		m.hooksStopped = false
		err = m.installTmuxHooks()
		m.wstate.setHooksInstalled(err, "")
		m.hooksMu.Unlock()
	})
	if err != nil {
		log.Printf("session: failed to install tmux hooks: %v (continuing without push; the watcher retries)", err)
	}

	// Start session watcher with a child context.
	watchCtx, cancel := context.WithCancel(ctx)
	m.cancelWatch = cancel
	m.runCtx = watchCtx
	var state tmux.ServerState
	st.Run("serverState", func() { state = m.tmux.ServerState() })
	m.wstate.setTmuxAlive(state == tmux.ServerUp)
	m.recordServerState(state)
	m.core.TmuxAliveFunc = m.TmuxAlive
	m.watchSessions(watchCtx)
	log.Printf("session: start: %s", st)

	// OnSubscribe: the current tmux value first (#1474 spec D3; it never
	// waits on a tmux read), then the initial sessions snapshot.
	m.core.Events.OnSubscribe(m.sendTmuxStatus)
	m.core.Events.OnSubscribe(m.sendSessionsSnapshot)

	return nil
}

// sendSessionsSnapshot pushes a versioned session list to one new subscriber.
//
// The SPA keeps a new connection's attach gate shut until it has reconciled
// a first sessions frame, and with an unchanged list no push will ever come,
// so a failed snapshot is not the end of it (#1293): it is retried in the
// background (retrySessionsSnapshot), and if every retry fails too the
// connection is closed so the client reconnects and asks again — as it is at
// once when a snapshot is read but cannot be queued. A retried
// snapshot may land after a push on the same connection; each carries its own
// seq and the client orders by it (spec 2026-09-23 §3.3/§3.4).
func (m *SessionModule) sendSessionsSnapshot(sub *core.EventSubscriber) {
	ctx, cancel := m.listReadContext()
	defer cancel()
	if err := m.trySessionsSnapshot(ctx, sub); err != nil {
		log.Printf("session: OnSubscribe list error: %v (retrying in background)", err)
		m.snapshotRetriesLive.Add(1)
		go m.retrySessionsSnapshot(sub)
	}
}

// trySessionsSnapshot reads a versioned list under ctx and queues it for sub.
// Only a failed read is an error, the one outcome worth a retry. nil means
// the attempt is over: the frame was queued, or it could not be — a
// subscriber already removed is left alone, and a full send buffer means the
// client is too slow to drain it, so the connection is closed for the client
// to reconnect (re-reading would not help: the read was not the problem).
func (m *SessionModule) trySessionsSnapshot(ctx context.Context, sub *core.EventSubscriber) error {
	v, err := m.versionedList(ctx)
	if err != nil {
		return err
	}
	data, err := json.Marshal(v.hostEvent())
	if err != nil {
		log.Printf("session: OnSubscribe marshal error: %v", err)
		return nil
	}
	if sub.TrySend(data) {
		return nil
	}
	select {
	case <-sub.Done(): // already removed: nothing to close
	default:
		log.Printf("session: OnSubscribe snapshot could not be queued (send buffer full); closing the connection so the client reconnects")
		m.core.Events.Remove(sub)
	}
	return nil
}

// retrySessionsSnapshot retries a failed subscribe snapshot after each delay,
// each try with a fresh read budget. Everything it does — the waits and the
// reads — ends as soon as the connection does (or the module stops); if every
// try fails it closes the connection so the client reconnects.
func (m *SessionModule) retrySessionsSnapshot(sub *core.EventSubscriber) {
	defer m.snapshotRetriesLive.Add(-1)
	run := m.runCtx
	if run == nil {
		run = context.Background()
	}
	life, endLife := context.WithCancel(run)
	defer endLife()
	go func() {
		select {
		case <-sub.Done():
			endLife()
		case <-life.Done():
		}
	}()

	delays := m.snapshotRetryDelays
	if delays == nil {
		delays = defaultSnapshotRetryDelays
	}
	for i, d := range delays {
		t := time.NewTimer(d)
		select {
		case <-life.Done():
			t.Stop()
			return
		case <-t.C:
		}
		ctx, cancel := context.WithTimeout(life, m.readTimeout())
		err := m.trySessionsSnapshot(ctx, sub)
		cancel()
		if err == nil {
			return
		}
		if life.Err() != nil {
			return
		}
		log.Printf("session: OnSubscribe snapshot retry %d/%d failed: %v", i+1, len(delays), err)
	}
	log.Printf("session: OnSubscribe snapshot failed after %d retries; closing the connection so the client reconnects", len(delays))
	m.core.Events.Remove(sub)
}

func (m *SessionModule) Stop(_ context.Context) error {
	// Cancel watcher goroutines.
	if m.cancelWatch != nil {
		m.cancelWatch()
		// The wait-for child dies by the cancel (CommandContext kills it) and exec.Cmd.Run reaps it in the
		// goroutine that started it. A restart execs in place right after Stop: a child not yet reaped by then
		// is a zombie of this pid for good (#2137), so wait for the goroutines. Bounded: a broadcast stuck on
		// something else must not hold the shutdown.
		m.joinWatchers(watchJoinTimeout)
	}
	// Wait for any watcher recovery in flight; one that starts later sees
	// runCtx cancelled or hooksStopped (lifeMu, #1474 spec D4).
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()
	// The tmux hooks stay (#1109). They are global to the tmux server and the
	// same for every daemon on it (a wait-for signal, nothing of ours in them),
	// so taking them off here pulled them from a second daemon still running
	// on that server, which fell back to the 5 s poll without knowing. An
	// operator's explicit remove (POST /api/hooks/tmux/setup) is the way to
	// take them off. Under hooksMu, after any install in flight, and marked
	// stopped so none follows (#1473 D3.1).
	m.hooksMu.Lock()
	defer m.hooksMu.Unlock()
	m.hooksStopped = true
	return nil
}

// watchJoinTimeout bounds Stop's wait for the watcher goroutines.
const watchJoinTimeout = 2 * time.Second

// joinWatchers waits for the watcher goroutines, at most d.
func (m *SessionModule) joinWatchers(d time.Duration) {
	done := make(chan struct{})
	go func() {
		m.watchWG.Wait()
		close(done)
	}()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
		log.Printf("session: watcher goroutines still running after %v; stopping anyway", d)
	}
}
