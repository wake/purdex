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
	"sync"
	"time"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/quota"
)

const (
	maxSessions    = 512
	identityTTL    = 30 * time.Second
	atOnlyEvery    = 5 * time.Minute // a changed reading time alone is written at most this often
	sessionRetain  = 90 * 24 * time.Hour
	provider       = "claude"
	eventName      = "quota.changed"
	writerQueueLen = 1
)

type lastSeen struct {
	sig string
	n   uint64
}

type cachedID struct {
	id quota.Identity
	at time.Time
}

// Module implements core.Module and quota.StatuslineSink.
type Module struct {
	home string // injected: tests never see the real home
	now  func() time.Time
	core *core.Core

	mu        sync.Mutex // guards everything below; no file or database work is done under it
	store     *Store
	ready     bool
	initErr   string
	readings  map[string]quota.Reading // provider/account_id
	dirty     map[string]bool          // to write; true when the change is visible (to broadcast too)
	lastWrite map[string]int64
	last      map[string]lastSeen // session -> the windows it sent last
	seq       uint64
	ids       map[string]cachedID // config dir -> account, for identityTTL

	inflight sync.WaitGroup // observers inside the store; Stop waits for them
	writeMu  sync.Mutex     // one writer: a later value is never overwritten by an earlier one
	kick     chan struct{}
	quit     chan struct{}
	done     chan struct{}
}

// New returns the module for the given home directory.
func New(home string) *Module {
	return &Module{home: home, now: time.Now, kick: make(chan struct{}, writerQueueLen)}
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
	if err == nil {
		loaded, err = st.Readings()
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
	m.last, m.ids = map[string]lastSeen{}, map[string]cachedID{}
	for _, r := range loaded {
		m.readings[r.Provider+"/"+r.AccountID] = r
	}
	c.Registry.Register(quota.StatuslineKey, m)
	return nil
}

// Status is what the daemon reports (the quota.v1 capability follows `ready`).
func (m *Module) Status() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return map[string]any{"ready": m.ready, "init_error": m.initErr}
}

// Start forgets old sessions and runs the writer until Stop.
func (m *Module) Start(context.Context) error {
	m.mu.Lock()
	if !m.ready || m.quit != nil {
		m.mu.Unlock()
		return nil
	}
	m.quit, m.done = make(chan struct{}), make(chan struct{})
	quit, done := m.quit, m.done
	st := m.store
	m.mu.Unlock()
	if err := st.Sweep(m.now().Add(-sessionRetain).UnixMilli()); err != nil {
		log.Printf("[quota] sweep: %v", err)
	}
	go func() {
		defer close(done)
		for {
			select {
			case <-quit:
				return
			case <-m.kick:
				m.drain()
			}
		}
	}()
	return nil
}

// Stop refuses new observations, waits for the running ones and the writer, and writes what is left. Close releases the store.
func (m *Module) Stop(context.Context) error {
	m.mu.Lock()
	wasReady, quit, done := m.ready, m.quit, m.done
	m.ready, m.quit, m.done = false, nil, nil
	m.mu.Unlock()
	if !wasReady {
		return nil
	}
	m.inflight.Wait()
	if quit != nil {
		close(quit)
		<-done
	}
	m.drain()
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

func (m *Module) claudeDir() string { return filepath.Join(m.home, ".claude") }

// identity is quota.ClaudeIdentity with a short cache: the statusLine arrives on every redraw.
func (m *Module) identity(dir string) (quota.Identity, error) {
	m.mu.Lock()
	c, ok := m.ids[dir]
	m.mu.Unlock()
	if ok && m.now().Sub(c.at) < identityTTL {
		return c.id, nil
	}
	m.core.CfgMu.RLock()
	hostID := m.core.Cfg.HostID
	m.core.CfgMu.RUnlock()
	id, err := quota.ClaudeIdentity(m.home, dir, hostID)
	if err != nil {
		return id, err
	}
	m.mu.Lock()
	if m.ids != nil {
		m.ids[dir] = cachedID{id, m.now()}
	}
	m.mu.Unlock()
	return id, nil
}

// enter admits one observer; false when the module is off or stopping.
func (m *Module) enter() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.ready {
		return false
	}
	m.inflight.Add(1)
	return true
}

// ObserveStatusline takes one statusLine post. The transcript path is only compared with the known config directory, never used to
// build a path.
func (m *Module) ObserveStatusline(raw json.RawMessage) {
	if !m.enter() {
		return
	}
	defer m.inflight.Done()
	now := m.now().UnixMilli()
	sl, ok := quota.ParseStatusline(raw, now)
	if !ok || sl.SessionID == "" || filepath.Clean(sl.ConfigDir) != m.claudeDir() {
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
	default:
		return
	}
	select {
	case m.kick <- struct{}{}:
	default:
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

// drain writes what changed and announces the visible changes. One writer at a time, and it reads the newest value when it writes.
func (m *Module) drain() {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.mu.Lock()
	var batch []quota.Reading
	visible := false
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
			continue
		}
		m.mu.Lock()
		m.lastWrite[r.Provider+"/"+r.AccountID] = now
		m.mu.Unlock()
	}
	if visible && m.core != nil && m.core.Events != nil {
		m.core.Events.Broadcast("", eventName, string(m.body()))
	}
}
