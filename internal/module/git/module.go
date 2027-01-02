// Package git answers "what has this conversation's agent changed": the working tree of the conversation's own directory against
// HEAD or the merge base, and the worktrees of its repo. Read only; the caller names a conversation, never a directory.
package git

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
)

const (
	agentKey    = "agent.module"
	maxRequests = 2               // requests that run git at the same time
	slotWait    = 5 * time.Second // how long a request waits for one of them
	reqDeadline = 10 * time.Second
	maxSnaps    = 16 // statuses remembered for the file endpoint
)

var errBusy = errors.New("git: busy")

// paneSource is the agent module's live panes of a session; workerSource the nex module's live worker (a soft dependency).
type paneSource interface {
	ConfirmedOwners(ctx context.Context, sessionID string) ([]agent.PaneOwner, error)
}
type workerSource interface {
	LiveWorker(ctx context.Context, sessionID string) (convfeed.ExecOwner, bool, error)
}

// Module is the "git" daemon module.
type Module struct {
	core    *core.Core
	panes   paneSource
	workers workerSource // nil: fetched from the registry per request
	r       runner
	wt      worktreeCache

	sem      chan struct{}
	slotWait time.Duration
	timeout  time.Duration // tests lower it

	mu      sync.Mutex
	flights map[string]*flight
	snaps   []snapshot // oldest first

	gh        ghRunner
	tea       *teaRunner
	ghSem     chan struct{}
	ghWait    time.Duration
	now       func() time.Time
	reviews   map[string]*reviewEntry
	reviewMax int
	gate      gate
}

// snapshot is what the latest status of a (root, scope) listed; the file endpoint reads only what it names (spec 3.3).
type snapshot struct {
	root, scope, rev string
	files            map[string]file
}

// flight is one status being computed; whoever asks for the same (cwd, scope) meanwhile waits for it.
type flight struct {
	done chan struct{}
	st   *Status
	err  error
}

func New() *Module {
	m := &Module{sem: make(chan struct{}, maxRequests), slotWait: slotWait, timeout: reqDeadline, flights: map[string]*flight{},
		ghSem: make(chan struct{}, maxGH), ghWait: ghSlotWait, now: time.Now, reviews: map[string]*reviewEntry{}, reviewMax: reviewMax}
	now := func() time.Time { return m.now() } // tests replace m.now
	m.gate.now = now
	m.gh.paused = func() bool { return m.gate.admit(githubServer, 0) != nil }
	m.gh.limited = func() { m.gate.limited(githubServer, rateBackoff) }
	m.tea = &teaRunner{now: now, limited: m.gate.limited,
		admit: func(server string) error { return m.gate.admit(server, teaPerMinute) }}
	return m
}

func (m *Module) Name() string           { return "git" }
func (m *Module) Dependencies() []string { return []string{"agent"} }

func (m *Module) Init(c *core.Core) error {
	m.core = c
	m.panes = c.Registry.MustGet(agentKey).(paneSource)
	return nil
}

func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/git/status", m.handleStatus)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/git/worktrees", m.handleWorktrees)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/git/file", m.handleFile)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/git/review", m.handleReview)
	mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/git/review/feedback", m.handleFeedback)
}

func (m *Module) Start(context.Context) error { return nil }
func (m *Module) Stop(context.Context) error  { return nil }

// worker is the nex module's lookup, when nex is loaded.
func (m *Module) worker() workerSource {
	if m.workers != nil {
		return m.workers
	}
	if m.core == nil || m.core.Registry == nil {
		return nil
	}
	svc, _ := m.core.Registry.Get(convfeed.ExecOwnerKey)
	w, _ := svc.(workerSource)
	return w
}

// begin takes one of the request slots (waiting at most slotWait) and starts the request's deadline, which covers every git it runs.
func (m *Module) begin(ctx context.Context) (context.Context, func(), error) {
	t := time.NewTimer(m.slotWait)
	defer t.Stop()
	select {
	case m.sem <- struct{}{}:
	case <-t.C:
		return nil, nil, errBusy
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	}
	rctx, cancel := context.WithTimeout(context.Background(), m.timeout) // not the client's: a gone client does not cut a shared status short
	return rctx, func() { cancel(); <-m.sem }, nil
}

// status runs one status per (cwd, scope) at a time; the flight runs on its own context, so a caller that goes away does not fail the others.
func (m *Module) status(ctx context.Context, cwd, scope string) (*Status, error) {
	key := cwd + "\x00" + scope
	m.mu.Lock()
	f := m.flights[key]
	if f == nil {
		f = &flight{done: make(chan struct{})}
		m.flights[key] = f
		go func() {
			f.st, f.err = m.runStatus(cwd, scope)
			m.mu.Lock()
			delete(m.flights, key)
			m.mu.Unlock()
			close(f.done)
		}()
	}
	m.mu.Unlock()
	select {
	case <-f.done:
		return f.st, f.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (m *Module) runStatus(cwd, scope string) (*Status, error) {
	ctx, done, err := m.begin(context.Background())
	if err != nil {
		return nil, err
	}
	defer done()
	rp, err := m.r.openRepo(ctx, cwd)
	if err != nil {
		return nil, err
	}
	st, err := m.r.status(ctx, rp, scope)
	if err != nil {
		return nil, err
	}
	sn := snapshot{root: rp.root, scope: scope, rev: st.Rev, files: make(map[string]file, len(st.Files))}
	for _, f := range st.Files {
		sn.files[f.Path] = *f
	}
	m.remember(sn)
	return st, nil
}

func (m *Module) remember(sn snapshot) {
	m.mu.Lock()
	defer m.mu.Unlock()
	kept := m.snaps[:0]
	for _, o := range m.snaps {
		if o.root != sn.root || o.scope != sn.scope {
			kept = append(kept, o)
		}
	}
	m.snaps = append(kept, sn)
	if len(m.snaps) > maxSnaps {
		m.snaps = m.snaps[len(m.snaps)-maxSnaps:]
	}
}

// lookup finds a file of the remembered status with exactly this rev; anything else is stale.
func (m *Module) lookup(root, scope, rev, path string) (file, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, sn := range m.snaps {
		if sn.root == root && sn.scope == scope && sn.rev == rev {
			f, ok := sn.files[path]
			return f, ok
		}
	}
	return file{}, false
}

func (m *Module) worktrees(ctx context.Context, cwd string) ([]worktree, error) {
	rctx, done, err := m.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	rp, err := m.r.openRepo(rctx, cwd)
	if err != nil {
		return nil, err
	}
	return m.r.worktrees(rctx, &m.wt, rp)
}

// file serves one file of the latest status: root and rev must still be the current ones, and the path one the status listed.
func (m *Module) file(ctx context.Context, cwd, scope, root, rev, path string) (*FileView, error) {
	rctx, done, err := m.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	rp, err := m.r.openRepo(rctx, cwd)
	if err != nil {
		return nil, err
	}
	if root != rp.root {
		return nil, errRootChanged
	}
	f, ok := m.lookup(root, scope, rev, path)
	if !ok {
		return nil, errStaleRev
	}
	return m.r.file(rctx, rp, rev, f)
}
