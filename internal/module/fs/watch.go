package fs

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/core"
)

const (
	watchInterval   = 500 * time.Millisecond
	watchLease      = 60 * time.Second
	watchMaxSettle  = 5 * time.Second
	watchPerClient  = 200
	watchPerHost    = 1000
	watchStateOK    = "ok"
	watchStateGone  = "missing"
	watchStateError = "error"
	watchSettling   = "settling"
)

var (
	errTooMany = errors.New("too many paths for one client")
	errFull    = errors.New("the host is watching too many distinct paths")
)

type watchFile struct {
	Path  string `json:"path"`
	State string `json:"state"`
	Size  *int64 `json:"size,omitempty"`
	Mtime *int64 `json:"mtime,omitempty"`
	Stamp string `json:"stamp,omitempty"`
}

// diskState is what one stat said; two states are the same when state and stamp are.
type diskState struct {
	state, stamp string
	size, mtime  int64
}

type pathWatch struct {
	seen         *diskState // the last stat
	confirmed    *diskState // what clients were last told; nil until the first send
	stable       bool       // seen has been the same twice running
	pendingSince time.Time  // when seen began to differ from confirmed; zero while they agree
	owed         bool       // someone was answered "settling", so an event is due once it settles
}

type watchClient struct {
	paths   []string
	expires time.Time
}

// watcher polls the paths clients ask for. Pure state machine: set, look and apply take the time, stat is a field.
type watcher struct {
	mu      sync.Mutex
	clients map[string]*watchClient
	paths   map[string]*pathWatch

	stat     func(string) (os.FileInfo, error)
	interval time.Duration
	emit     func([]watchFile)
	now      func() time.Time

	ctx     context.Context
	cancel  context.CancelFunc
	running bool          // a run goroutine exists; guarded by mu together with clients
	done    chan struct{} // closed when the latest run goroutine has returned
	say     sync.Mutex    // held to announce and to cancel, taken before mu: after stop nothing is announced
}

func newWatcher() *watcher {
	return &watcher{
		clients: map[string]*watchClient{}, paths: map[string]*pathWatch{},
		stat: os.Stat, interval: watchInterval, now: time.Now,
	}
}

func (s *diskState) same(o *diskState) bool {
	return s != nil && o != nil && s.state == o.state && s.stamp == o.stamp
}

func (s *diskState) file(path string) watchFile {
	f := watchFile{Path: path, State: s.state}
	if s.state == watchStateOK {
		size, mtime := s.size, s.mtime
		f.Size, f.Mtime, f.Stamp = &size, &mtime, s.stamp
	}
	return f
}

func statState(stat func(string) (os.FileInfo, error), p string) *diskState {
	fi, err := stat(p)
	switch {
	case err == nil:
		return &diskState{state: watchStateOK, stamp: stampOf(fi), size: fi.Size(), mtime: fi.ModTime().UnixMilli()}
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return &diskState{state: watchStateGone}
	}
	return &diskState{state: watchStateError}
}

// dropExpired and prune need mu.
func (w *watcher) dropExpired(now time.Time) {
	for id, c := range w.clients {
		if !now.Before(c.expires) {
			delete(w.clients, id)
		}
	}
}

func (w *watcher) prune() {
	want := map[string]struct{}{}
	for _, c := range w.clients {
		for _, p := range c.paths {
			want[p] = struct{}{}
		}
	}
	for p := range w.paths {
		if _, ok := want[p]; !ok {
			delete(w.paths, p)
		}
	}
}

// set replaces a client's list (empty removes the client) and answers with what each path looks like now.
// A rejected list leaves the client's old list and lease alone.
func (w *watcher) set(client string, paths []string, now time.Time) ([]watchFile, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.dropExpired(now)
	// Pruned on the way out: a path nobody watches keeps no state, so a later subscriber is never told what it once was.
	defer w.prune()
	if len(paths) == 0 {
		delete(w.clients, client)
		return []watchFile{}, nil
	}
	if len(paths) > watchPerClient {
		return nil, errTooMany
	}
	distinct := map[string]struct{}{}
	for id, c := range w.clients {
		if id == client {
			continue
		}
		for _, p := range c.paths {
			distinct[p] = struct{}{}
		}
	}
	for _, p := range paths {
		distinct[p] = struct{}{}
	}
	if len(distinct) > watchPerHost {
		return nil, errFull
	}
	w.clients[client] = &watchClient{paths: paths, expires: now.Add(watchLease)}
	files := make([]watchFile, 0, len(paths))
	for _, p := range paths {
		ps := w.paths[p]
		if ps == nil {
			ps = &pathWatch{}
			w.paths[p] = ps
		}
		if ps.confirmed != nil && ps.stable {
			files = append(files, ps.confirmed.file(p))
			continue
		}
		ps.owed = true
		files = append(files, watchFile{Path: p, State: watchSettling})
	}
	w.startLocked()
	return files, nil
}

// looked is one path's stat, with the entry it was taken for.
type looked struct {
	path  string
	ps    *pathWatch
	state *diskState
}

// look is the first half of a period: who is still watched, then one stat each, outside the lock.
func (w *watcher) look(now time.Time) []looked {
	w.mu.Lock()
	w.dropExpired(now)
	w.prune()
	looks := make([]looked, 0, len(w.paths))
	for p, ps := range w.paths {
		looks = append(looks, looked{path: p, ps: ps})
	}
	w.mu.Unlock()
	for i := range looks {
		looks[i].state = statState(w.stat, looks[i].path)
	}
	return looks
}

// apply is the second half: it returns the files to announce, sorted by path. now is when the looks came back, so a
// stat that hung does not eat into the 5 s.
func (w *watcher) apply(looks []looked, now time.Time) []watchFile {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []watchFile
	for _, l := range looks {
		ps := l.ps
		if w.paths[l.path] != ps { // dropped meanwhile; one dropped and watched again starts over
			continue
		}
		if ps.seen.same(l.state) {
			ps.stable = true
		} else {
			ps.seen, ps.stable = l.state, false
		}
		// Changed and changed back is not waiting, so the 5 s cap only counts a real difference.
		differs := !ps.seen.same(ps.confirmed)
		if !differs {
			ps.pendingSince = time.Time{}
		} else if ps.pendingSince.IsZero() {
			ps.pendingSince = now
		}
		if (ps.stable && (differs || ps.owed)) || (differs && now.Sub(ps.pendingSince) >= watchMaxSettle) {
			ps.confirmed, ps.owed, ps.pendingSince = ps.seen, false, time.Time{}
			out = append(out, ps.seen.file(l.path))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// start hands the watcher its lifetime; polling begins once someone subscribes.
func (w *watcher) start(ctx context.Context) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.ctx, w.cancel = context.WithCancel(ctx)
	w.startLocked()
}

// stop ends polling for good and waits for the goroutine, but no longer than ctx: a stat on a dead mount may never come
// back, and the daemon's shutdown must not wait for it.
func (w *watcher) stop(ctx context.Context) {
	w.say.Lock() // an announcement under way goes out first; it never holds this across a stat
	w.mu.Lock()
	if w.cancel != nil {
		w.cancel()
	}
	done := w.done
	w.mu.Unlock()
	w.say.Unlock()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// startLocked launches the one run goroutine; running is set under the same lock that looks at the clients.
func (w *watcher) startLocked() {
	if w.running || w.ctx == nil || w.ctx.Err() != nil || len(w.clients) == 0 {
		return
	}
	w.running, w.done = true, make(chan struct{})
	go w.run(w.ctx, w.done)
}

func (w *watcher) run(ctx context.Context, done chan struct{}) {
	defer close(done)
	t := time.NewTicker(w.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
		case <-t.C:
		}
		w.mu.Lock()
		if ctx.Err() != nil || len(w.clients) == 0 {
			w.running = false
			w.mu.Unlock()
			return
		}
		w.mu.Unlock()
		looks := w.look(w.now())
		w.say.Lock()
		if ctx.Err() == nil { // stopped while a stat was out: nothing more is announced
			// The clock is read again: the 5 s starts when the stats are back, not when they were asked for.
			if files := w.apply(looks, w.now()); len(files) > 0 && w.emit != nil {
				w.emit(files)
			}
		}
		w.say.Unlock()
	}
}

var watchClientID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// handleWatch replaces a client's watch list. It never stats: the watcher's period does, off the request path.
func (m *FsModule) handleWatch(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		Client string   `json:"client"`
		Paths  []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	bad := func(msg string) { jsonError(w, msg, http.StatusBadRequest, "invalid_request") }
	if !watchClientID.MatchString(req.Client) {
		bad("client must be 1-64 of A-Z a-z 0-9 _ -")
		return
	}
	seen := map[string]struct{}{}
	paths := make([]string, 0, len(req.Paths))
	for _, p := range req.Paths {
		// Answers and events echo the path as sent, so a path that would be cleaned is refused instead.
		if !validatePath(p) || filepath.Clean(p) != p {
			bad("paths must be clean absolute paths")
			return
		}
		if _, dup := seen[p]; !dup {
			seen[p] = struct{}{}
			paths = append(paths, p)
		}
	}
	files, err := m.watch.set(req.Client, paths, m.watch.now())
	switch {
	case errors.Is(err, errTooMany):
		bad(err.Error())
		return
	case errors.Is(err, errFull):
		jsonError(w, err.Error(), http.StatusTooManyRequests, "watch_full")
		return
	}
	jsonOK(w, map[string]any{"ttlSeconds": int(watchLease / time.Second), "files": files})
}

// emitChanged sends one period's changes to every fs=v1 connection, whichever path each client watches (they filter).
// Strict: a connection that cannot take it is closed and its reconnect re-posts the watch list for the full state.
func (m *FsModule) emitChanged(files []watchFile) {
	if m.events == nil {
		return
	}
	val, err := json.Marshal(map[string]any{"files": files})
	if err != nil {
		return
	}
	m.events.BroadcastStrictTo(core.FeatureFsV1, core.HostEvent{Type: "fs.changed", Value: string(val)})
}
