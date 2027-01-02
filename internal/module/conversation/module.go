// Package conversation serves one Claude Code conversation over HTTP: a window of its turns, normalized by ccnorm and
// followed from its transcript file by convfeed (spec docs/specs/2026-10-08-interface-u1-spec.md §8.2). The package
// holds the cache of followed conversations and the resolver that finds a session's transcript; the handlers only
// validate, acquire, refresh and encode.
package conversation

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convturns"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/slashcmds"
	"github.com/wake/purdex/internal/team"
)

// OwnerSource finds the confirmed live panes of a Claude Code session: the agent module.
type OwnerSource interface {
	ConfirmedOwners(ctx context.Context, sessionID string) ([]agent.PaneOwner, error)
}

// LightSource reads the current light of one confirmed frame without the full owner lookup (no tmux, no process
// walk): the agent module. Optional: without it the light is only as fresh as the last full lookup.
type LightSource interface {
	LightStatus(sessionID, frameID string) (status string, ok bool)
}

// LightGenerationSource is the optional half of LightSource that makes a quiet stream cheap: a counter that moves whenever the
// agent module took in something that can change a conversation's light, abort or background list (G3c). A source without
// it is polled in full on every tick, as before.
type LightGenerationSource interface {
	LightGeneration() uint64
}

// AbortSource tells when the Purdex mod last interrupted the session's main turn (`$.turn.abort` writes no interruption
// marker into the transcript, so the model cannot know). Optional: without it such a turn stays running until the next one.
type AbortSource interface {
	AbortedAt(sessionID string) (at time.Time, ok bool)
}

// BackgroundSource tells what background work (shell commands, subagents, monitors…) the session's last Stop hook listed: the agent module.
// Optional: without it the header carries none.
type BackgroundSource interface {
	BackgroundWork(sessionID string) (agent.HookBackground, bool)
}

const (
	// maxBody is the largest encoded response body (spec §8.2).
	maxBody = 4 << 20
	// sweepEvery is how often the cache drops idle entries when no request comes.
	sweepEvery = time.Minute
	// maxSearches and searchBatchBudget bound what transcript search costs (spec §6). The budget is 400 ms rather than 250:
	// Latin text measured 11.85 MB/s on a busy host (2026-12-29), under the spec's 20 MB/s mark.
	maxSearches       = 2
	searchBatchBudget = 400 * time.Millisecond
	agentKey          = "agent.module"
)

// Module is the "conversation" daemon module.
type Module struct {
	core     *core.Core
	index    convfeed.IndexLookup
	feed     team.ApprovalFeed
	cache    *convfeed.Cache
	resolver *convfeed.Resolver
	others   map[string]provider // providers besides Claude Code, by name; none yet
	light    LightSource         // nil: no cheap light
	aborts   AbortSource         // nil: a mod interrupt is not seen in the model
	bg       BackgroundSource    // nil: the header carries no background work
	maxBody  int                 // tests lower it
	// optional: where a session's predecessor is read from (a relay's lineage, a recorded /clear); nil answers none
	relayPred team.PredecessorReader
	clearPred agent.PredecessorReader
	subSem    chan struct{}
	searchSem chan struct{}    // bounds the searches scanning at once
	now       func() time.Time // the search batch clock; tests step it

	slash slashcmds.Cache // command lists (slash_commands.go)

	loads *loadWriter // nil: loads are not measured (load_stats.go)

	// typed submit (K-1a-2)
	td             *typedDeps   // nil: the daemon's services; tests inject
	tune           typedTuning  // zero: the spec's timings
	locks          sidLocks     // by Claude Code session id, shared by both submit routes
	paneLocks      sidLocks     // by tmux pane id, the typed route only (taken before the session lock)
	keysSeen       keysLedger   // ids typed blind (no mod)
	recalls        recallLedger // answers of recall requests that pressed Up (K-1b)
	taken          recallTaken  // rows a recall brought back that the feed may still list as queued
	sendNows       recallLedger // answers of send-now requests that pressed the keys (MS2-2), keyed like recalls
	stages         stageLedger  // where each sent client_msg_id is on its way to the transcript
	ready          atomic.Bool  // Init succeeded (Status)
	afterStageRead func()       // test seam: runs in the stage observer after it read the items, before it compares them
	finMu          sync.Mutex
	finalising     map[string]struct{} // ids with a finaliser running

	mu      sync.Mutex
	cur     *generation // the latest Start's (kept after Stop: its context is cancelled, so nothing is admitted)
	running bool        // a Start whose sweeper has not returned yet
	idle    sync.WaitGroup
	tweak   wsTuning
}

// generation is one Start..Stop lifetime: its sweeper, and the WebSockets that live in it. A later Start makes a new
// one, so an earlier Stop never waits for (or cancels) connections of the next lifetime.
type generation struct {
	ctx         context.Context
	cancel      context.CancelFunc
	sweeperDone chan struct{}
	ws          sync.WaitGroup
}

// wsTuning lets tests shorten the live stream's timings and queue; zero values are the spec's.
type wsTuning struct {
	poll, reresolve time.Duration
	full            time.Duration // the longest a stream goes without a full pass (the quiet-stream gate, G3c)
	queue           int
	sweep           time.Duration // how often the caches drop idle entries
}

func (m *Module) pollEvery() time.Duration {
	if m.tweak.poll > 0 {
		return m.tweak.poll
	}
	return defaultPollEvery
}

func (m *Module) fullEvery() time.Duration {
	if m.tweak.full > 0 {
		return m.tweak.full
	}
	return defaultFullEvery
}

func (m *Module) reresolveEvery() time.Duration {
	if m.tweak.reresolve > 0 {
		return m.tweak.reresolve
	}
	return defaultReresolveEvery
}

func (m *Module) sweepInterval() time.Duration {
	if m.tweak.sweep > 0 {
		return m.tweak.sweep
	}
	return sweepEvery
}

func (m *Module) queueCap() int {
	if m.tweak.queue > 0 {
		return m.tweak.queue
	}
	return sendQueue
}

// admitWS counts one more live WebSocket and returns the context it lives in and the counter to call Done on: the
// current lifetime's (refused once its Stop has begun), or Background for a module that was never started (tests).
// Stop cancels under the same lock, so a connection is either refused or counted before Stop starts to wait.
func (m *Module) admitWS() (ctx context.Context, wg *sync.WaitGroup, ok bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur == nil {
		m.idle.Add(1)
		return context.Background(), &m.idle, true
	}
	if m.cur.ctx.Err() != nil {
		return nil, nil, false
	}
	m.cur.ws.Add(1)
	return m.cur.ctx, &m.cur.ws, true
}

// New returns the module.
func New() *Module {
	return &Module{maxBody: maxBody, subSem: make(chan struct{}, maxSubagentReads), searchSem: make(chan struct{}, maxSearches), now: time.Now}
}

// WithIndex sets the conversation index the resolver consults after the live pane (nil: the bounded lookup only).
func (m *Module) WithIndex(idx convfeed.IndexLookup) *Module {
	m.index = idx
	return m
}

// Status makes the core's moduleReady("conversation") true from a successful Init, which is what announces
// conversations.stages.v1 in /api/info.
func (m *Module) Status() map[string]any { return map[string]any{"ready": m.ready.Load()} }

func (m *Module) Name() string           { return "conversation" }
func (m *Module) Dependencies() []string { return []string{"agent", "team"} }

func (m *Module) Init(c *core.Core) error {
	m.core = c
	svc, ok := c.Registry.Get(agentKey)
	if !ok {
		return fmt.Errorf("conversation: service %q not registered", agentKey)
	}
	owners, ok := svc.(OwnerSource)
	if !ok {
		return fmt.Errorf("conversation: service %q does not implement OwnerSource (%T)", agentKey, svc)
	}
	m.light, _ = svc.(LightSource)
	m.aborts, _ = svc.(AbortSource)
	m.bg, _ = svc.(BackgroundSource)
	fsvc, ok := c.Registry.Get(team.ApprovalFeedKey)
	if !ok {
		return fmt.Errorf("conversation: service %q not registered", team.ApprovalFeedKey)
	}
	feed, ok := fsvc.(team.ApprovalFeed)
	if !ok {
		return fmt.Errorf("conversation: service %q does not implement team.ApprovalFeed (%T)", team.ApprovalFeedKey, fsvc)
	}
	m.feed = feed
	home, err := os.UserHomeDir()
	if err != nil {
		return fmt.Errorf("conversation: home directory: %w", err)
	}
	if tsvc, ok := c.Registry.Get(team.PredecessorReaderKey); ok {
		m.relayPred, _ = tsvc.(team.PredecessorReader)
	}
	if asvc, ok := c.Registry.Get(agent.PredecessorReaderKey); ok {
		m.clearPred, _ = asvc.(agent.PredecessorReader)
	}
	m.cache = convfeed.NewCache(convfeed.CacheOptions{})
	m.resolver = &convfeed.Resolver{Home: home, Owners: ownerAdapter{owners}, Index: m.index, ExecOwners: execAdapter{m}, Lifetime: m.lifetime}
	c.Registry.Register(convturns.Key, convturns.Reader(m)) // the session workbook reads a session's last turns
	m.ready.Store(true)
	return nil
}

func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}", m.handleSnapshot)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/subagents/{agent_id}", m.handleSubagent)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/prompts", m.handlePrompts)
	mux.HandleFunc("POST /api/conversations/{provider}/{session_id}/search", m.handleSearch) // admin only; the query is in the body
	mux.HandleFunc("POST /api/conversations/{provider}/{session_id}/opened", m.handleOpened) // what the App saw (load_opened.go); not a device route
	mux.HandleFunc("GET /ws/conversations/{provider}/{session_id}", m.handleWS)
	mux.HandleFunc("POST /api/conversations/{provider}/{session_id}/submit", m.handleSubmit) // through the session's mod (U3-0b); not a device route
	mux.HandleFunc("POST /api/conversations/{provider}/{session_id}/interrupt", m.handleInterrupt)
	mux.HandleFunc("GET /api/slash-commands", m.handleSlashCommands)                     // what the input box may send, and the models; a device route
	mux.HandleFunc("POST /api/sessions/{code}/submit", m.handleSessionSubmit)            // typing into Claude Code (K-1a-2); a device route
	mux.HandleFunc("POST /api/sessions/{code}/submit-reset", m.handleSessionSubmitReset) // submit that clears the way first (P2a-2); a device route
	mux.HandleFunc("POST /api/sessions/{code}/recall", m.handleSessionRecall)            // take the queued messages back into the app (K-1b); a device route
	mux.HandleFunc("POST /api/sessions/{code}/send-now", m.handleSessionSendNow)         // Claude Code's send now: its queued messages go out at once (MS2-2); a device route
}

// Start runs the cache sweepers in a new lifetime; a second Start while one runs does nothing.
func (m *Module) Start(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.running {
		return nil
	}
	gctx, cancel := context.WithCancel(ctx)
	g := &generation{ctx: gctx, cancel: cancel, sweeperDone: make(chan struct{})}
	m.cur, m.running = g, true
	caches := []*convfeed.Cache{m.cache}
	for _, p := range m.others {
		caches = append(caches, p.cache)
	}
	interval := m.sweepInterval()
	go func() {
		var sweepers sync.WaitGroup
		for _, c := range caches {
			sweepers.Add(1)
			go func() {
				defer sweepers.Done()
				c.Run(gctx, interval)
			}()
		}
		sweepers.Wait()
		m.mu.Lock() // the sweepers are gone: a later Start may begin again, whoever stopped this one
		if m.cur == g {
			m.running = false
		}
		m.mu.Unlock()
		close(g.sweeperDone)
	}()
	log.Println("[conversation] endpoints enabled")
	return nil
}

// lifetime is the context of the current lifetime, nil before the first Start.
func (m *Module) lifetime() context.Context {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cur == nil {
		return nil
	}
	return m.cur.ctx
}

// Stop ends the current lifetime: its sweeper and its WebSockets, and waits for both (or for ctx). The module counts as
// running until the sweeper has returned, so a concurrent Start does not start a second one.
func (m *Module) Stop(ctx context.Context) error {
	m.ready.Store(false) // the capabilities that follow Status stop being announced as the module stops
	m.mu.Lock()
	g := m.cur
	if g != nil {
		g.cancel() // under m.mu: admitWS refuses afterwards, or its connection was counted before the wait below
	}
	m.mu.Unlock()
	if g == nil {
		return nil
	}
	wsDone := make(chan struct{})
	go func() { g.ws.Wait(); close(wsDone) }()
	for _, ch := range []chan struct{}{g.sweeperDone, wsDone} {
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// ownerAdapter maps the agent module's panes to the resolver's owners.
type ownerAdapter struct{ src OwnerSource }

func (a ownerAdapter) LiveSessions(ctx context.Context, sessionID string) ([]convfeed.Owner, error) {
	panes, err := a.src.ConfirmedOwners(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	out := make([]convfeed.Owner, 0, len(panes))
	for _, p := range panes {
		out = append(out, convfeed.Owner{TranscriptPath: p.TranscriptPath, Status: p.Status, SeenAt: p.LastSeenAt, FrameID: p.FrameID})
	}
	return out, nil
}

// applyBackground sets the header's background work from the agent module's last Stop for this session (nothing when it listed none). Called
// after every refresh with applyAbort, under the entry's gate; the header only carries it while the conversation is live.
func (m *Module) applyBackground(entry *convfeed.Entry, sid string) {
	if m.bg == nil {
		return
	}
	var b convfeed.Background
	if w, ok := m.bg.BackgroundWork(sid); ok {
		b = convfeed.Background{Shell: w.Shell, Subagent: w.Subagent, Other: w.Other}
	}
	entry.SetBackground(b)
}

// applyAbort ends the entry's last running turn as interrupted when the mod reported interrupting this session after
// that turn began. Called after every refresh (the transcript has been read up to what is there), under the entry's gate.
func (m *Module) applyAbort(entry *convfeed.Entry, sid string) {
	if m.aborts == nil {
		return
	}
	if at, ok := m.aborts.AbortedAt(sid); ok {
		entry.InterruptRunning(at)
	}
}
