// Package quota keeps the usage readings of the accounts on this host (quota spec §3, §8 phase 1): today the 5h and 7d windows that
// Claude Code's statusLine carries. It takes them from the agent module's POST /api/agent/status, keeps them in memory with a copy in
// quota.db, serves them on GET /api/quota and announces changes as quota.changed. A store that cannot be opened turns the module
// off (no route, no capability) and the daemon goes on, like the notify module.
package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/quota"
)

const (
	maxSessions  = 512
	atOnlyEvery  = 5 * time.Minute // a changed reading time alone is written at most this often
	retryEvery   = time.Minute     // a failed write is tried again this often
	maxSessionID = 64
	provider     = "claude"
	eventName    = "quota.changed"
	queueLen     = 64
)

type lastSeen struct {
	sig string
	n   uint64
}

// Module implements core.Module and quota.StatuslineSink.
type Module struct {
	home       string // injected: tests never see the real home
	now        func() time.Time
	retryEvery time.Duration
	pollEvery  time.Duration
	sources    []quota.Source // fixed at construction, read-only after
	core       *core.Core

	mu        sync.Mutex // guards everything below; no file or database work is done under it; the readings are changed by the worker only
	store     *Store
	ready     bool
	initErr   string
	readings  map[string]quota.Reading // provider/account_id
	dirty     map[string]bool          // to write; true when the change is visible (to broadcast too)
	lastWrite map[string]int64
	last      map[string]lastSeen // session -> the windows it sent last
	seq       uint64
	lastGet   time.Time         // the last GET /api/quota: someone is watching
	refresh   bool              // a GET asked for refresh=1; the poller takes it
	announce  bool              // the logged-in account changed: announce even if no number did
	cur       map[string]string // source key -> the account logged in when last asked, "" for no login

	slots    map[slotKey]*slot    // the poller's alone once it runs
	noted    map[string]string    // source key -> what the log last said about it; the poller's alone, like misread
	misread  map[string]time.Time // source key -> since when nobody can read who is logged in
	fixed    map[string]bool      // the keys of the sources given to New
	extra    func() []quota.Source
	selected func(provider string) string

	in   chan json.RawMessage // statusLine posts for the worker
	kick chan struct{}        // the poller has something for the worker to write
	wake chan struct{}        // the poller should look now
	quit chan struct{}
	done chan struct{}

	pollCancel context.CancelFunc
	pollDone   chan struct{}
}

// New returns the module for the given home directory; the sources are the logins it polls (none: statusLine readings only).
func New(home string, sources ...quota.Source) *Module {
	fixed := map[string]bool{}
	for _, s := range sources {
		fixed[s.Key()] = true
	}
	return &Module{home: home, now: time.Now, retryEvery: retryEvery, pollEvery: pollEvery, sources: sources, fixed: fixed, cur: map[string]string{},
		in: make(chan json.RawMessage, queueLen), kick: make(chan struct{}, 1), wake: make(chan struct{}, 1)}
}

func (m *Module) Name() string           { return "quota" }
func (m *Module) Dependencies() []string { return nil }

// Init opens quota.db, loads the readings and registers the module as the statusLine sink. A failure leaves the module off.
func (m *Module) Init(c *core.Core) error {
	m.core = c
	c.CfgMu.RLock()
	dataDir := c.Cfg.DataDir
	c.CfgMu.RUnlock()
	st, err := OpenStore(filepath.Join(dataDir, "quota.db"))
	var loaded []quota.Reading
	var slots map[slotKey]*slot
	if err == nil {
		if loaded, err = st.Readings(); err == nil {
			slots, err = st.Slots()
		}
		for _, s := range slots {
			s.restored(m.now())
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		if st != nil {
			st.Close()
		}
		m.ready, m.initErr = false, err.Error()
		log.Printf("[quota] disabled: %v", err)
		return nil
	}
	m.store, m.ready, m.initErr = st, true, ""
	m.readings, m.dirty, m.lastWrite = map[string]quota.Reading{}, map[string]bool{}, map[string]int64{}
	m.last, m.slots, m.noted, m.misread = map[string]lastSeen{}, slots, map[string]string{}, map[string]time.Time{}
	for _, r := range loaded {
		m.readings[r.Provider+"/"+r.AccountID] = r
		if r.State != "ok" {
			for _, s := range m.sources { // the fixed source of that provider: an added account's state is not known yet
				if s.Provider() == r.Provider {
					m.noted[s.Key()] = r.State // so that the log says when a restart was the cure
				}
			}
		}
	}
	c.Registry.Register(quota.StatuslineKey, m)
	c.Registry.Register(quota.PlansKey, m)
	return nil
}

// Plans is account_id -> plan of the readings that have one. It reads memory under mu and calls no other module.
func (m *Module) Plans() map[string]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]string{}
	for _, r := range m.readings {
		if r.Plan != "" {
			out[r.AccountID] = r.Plan
		}
	}
	return out
}

// Status is what the daemon reports (the quota.v1 capability follows `ready`).
func (m *Module) Status() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return map[string]any{"ready": m.ready, "init_error": m.initErr}
}

// Start runs the worker until Stop: the one goroutine that takes the statusLine posts and writes the database, so a post never waits
// for a file or a lock and a later value is never overwritten by an earlier one.
func (m *Module) Start(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.ready || m.quit != nil {
		return nil
	}
	m.quit, m.done = make(chan struct{}), make(chan struct{})
	go m.work(m.quit, m.done)
	if len(m.sources) > 0 || m.extra != nil {
		var ctx context.Context
		ctx, m.pollCancel = context.WithCancel(context.Background())
		m.pollDone = make(chan struct{})
		go m.poll(ctx, m.pollDone)
	}
	return nil
}

func (m *Module) work(quit, done chan struct{}) {
	defer close(done)
	t := time.NewTicker(m.retryEvery)
	defer t.Stop()
	for {
		select {
		case <-quit:
			return
		case raw := <-m.in:
			m.observe(raw)
			m.drain()
		case <-m.kick:
			m.drain()
		case <-t.C:
			m.drain()
		}
	}
}

// finish takes the posts still queued and writes what is left.
func (m *Module) finish() {
	for {
		select {
		case raw := <-m.in:
			m.observe(raw)
		default:
			m.drain()
			return
		}
	}
}

// Stop refuses new observations, cancels and waits for the poller (a request in flight is cancelled with it), then waits for the
// worker and takes and writes what is left. Close releases the store.
func (m *Module) Stop(context.Context) error {
	m.mu.Lock()
	wasReady, quit, done, cancel, pollDone := m.ready, m.quit, m.done, m.pollCancel, m.pollDone
	m.ready, m.quit, m.done, m.pollCancel, m.pollDone = false, nil, nil, nil, nil
	m.mu.Unlock()
	if !wasReady {
		return nil
	}
	if cancel != nil {
		cancel()
		<-pollDone
	}
	m.saveSlots()
	if quit != nil {
		close(quit)
		<-done
	}
	m.finish()
	return nil
}

// RegisterRoutes mounts the one route; a module that is off has none (404).
func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	m.mu.Lock()
	ready := m.ready
	m.mu.Unlock()
	if ready {
		mux.HandleFunc("GET /api/quota", m.handleGet)
	}
}

// Close releases the store. Idempotent.
func (m *Module) Close() error {
	m.mu.Lock()
	st := m.store
	m.mu.Unlock()
	if st == nil {
		return nil
	}
	return st.Close()
}

// WithAccounts adds the logins of the accounts the host created (spec §6): sources lists the extra sources as they are now, selected
// gives the config directory of the account new sessions use for a provider ("" for the system default). Call it before Start.
func (m *Module) WithAccounts(sources func() []quota.Source, selected func(provider string) string) *Module {
	m.extra, m.selected = sources, selected
	return m
}

// allSources is the fixed sources and the added accounts' now; the caller does not change the slice.
func (m *Module) allSources() []quota.Source {
	if m.extra == nil {
		return m.sources
	}
	return append(slices.Clone(m.sources), m.extra()...)
}

// claudeDirKnown: the default directory, or one of an added account (compared as written, links are not followed).
func (m *Module) claudeDirKnown(dir string) bool {
	if dir == m.claudeDir() {
		return true
	}
	for _, src := range m.allSources() {
		if c, ok := src.(*quota.Claude); ok && filepath.Clean(c.ConfigDir) == dir {
			return true
		}
	}
	return false
}

func (m *Module) claudeDir() string { return filepath.Join(m.home, ".claude") }

// identity reads the account file every time: a cached answer would file the first numbers after a new login under the old account.
// It is only asked when a session's numbers changed or someone reads the quota.
func (m *Module) identity(dir string) (quota.Identity, error) {
	m.core.CfgMu.RLock()
	hostID := m.core.Cfg.HostID
	m.core.CfgMu.RUnlock()
	return quota.ClaudeIdentity(m.home, dir, hostID)
}

// ObserveStatusline queues one statusLine post for the worker and never waits. A post that finds the queue full is dropped: the
// session draws its numbers again.
func (m *Module) ObserveStatusline(raw json.RawMessage) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.ready {
		return
	}
	select {
	case m.in <- raw:
	default:
	}
}

// observe takes one post. The transcript path is only compared with the known config directory, never used to build a path.
func (m *Module) observe(raw json.RawMessage) {
	now := m.now().UnixMilli()
	sl, ok := quota.ParseStatusline(raw, now)
	if !ok || sl.SessionID == "" || len(sl.SessionID) > maxSessionID || !m.claudeDirKnown(filepath.Clean(sl.ConfigDir)) {
		return
	}
	for i := range sl.Windows { // the signature is the numbers only, not the time they arrived
		sl.Windows[i].At = 0
	}
	sig := fmt.Sprint(sl.Windows)
	for i := range sl.Windows {
		sl.Windows[i].At = now
	}
	m.mu.Lock()
	same := m.last[sl.SessionID].sig == sig
	m.mu.Unlock()
	if same { // Claude Code redraws with the last numbers it had
		return
	}
	id, err := m.identity(sl.ConfigDir)
	if err != nil {
		return
	}
	recorded, err := m.store.Seen(sl.SessionID, provider, id.AccountID, now)
	if err != nil {
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	m.remember(sl.SessionID, sig)
	if recorded != id.AccountID {
		return // the login changed under this session: whose numbers these are is unknown, the poller reads that account
	}
	key := provider + "/" + id.AccountID
	old, exists := m.readings[key]
	if !exists {
		old = quota.Reading{Provider: provider, AccountID: id.AccountID}
	}
	if old.Label == "" {
		old.Label = id.Label
	}
	res, changed := quota.MergeStatusline(old, sl.Windows)
	if !exists && len(res.Windows) == 0 {
		return
	}
	m.readings[key] = res
	_, queued := m.dirty[key]
	switch {
	case !exists || changed:
		m.dirty[key] = true
	case res.At != old.At && !queued && now-m.lastWrite[key] >= atOnlyEvery.Milliseconds():
		m.dirty[key] = false
	}
}

// remember keeps the last windows of at most maxSessions sessions, dropping the one seen longest ago. Call with mu held.
func (m *Module) remember(sessionID, sig string) {
	if _, ok := m.last[sessionID]; !ok && len(m.last) >= maxSessions {
		var oldest string
		var n uint64
		for id, l := range m.last {
			if oldest == "" || l.n < n {
				oldest, n = id, l.n
			}
		}
		delete(m.last, oldest)
	}
	m.seq++
	m.last[sessionID] = lastSeen{sig, m.seq}
}

// drain writes what changed and announces the visible changes. Worker only (or Stop, after it).
func (m *Module) drain() {
	m.mu.Lock()
	var batch []quota.Reading
	visible := m.announce
	m.announce = false
	for k, vis := range m.dirty {
		batch = append(batch, m.readings[k])
		visible = visible || vis
	}
	clear(m.dirty)
	st, now := m.store, m.now().UnixMilli()
	m.mu.Unlock()
	for _, r := range batch {
		if err := st.Put(r, now); err != nil {
			log.Printf("[quota] write: %v", err)
			m.mu.Lock()
			m.dirty[r.Provider+"/"+r.AccountID] = false // tried again within retryEvery; a visible change was announced already
			m.mu.Unlock()
			continue
		}
		m.mu.Lock()
		m.lastWrite[r.Provider+"/"+r.AccountID] = now
		m.mu.Unlock()
	}
	if visible && m.core != nil && m.core.Events != nil {
		// a notice only: paired phones hear /ws/host-events but may not read the quota (like pool.changed); readers GET /api/quota
		m.core.Events.Broadcast("", eventName, "{}")
	}
}
