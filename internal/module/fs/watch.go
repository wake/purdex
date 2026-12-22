package fs

import (
	"errors"
	"io/fs"
	"os"
	"sort"
	"sync"
	"syscall"
	"time"
)

const (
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

	stat func(string) (os.FileInfo, error)
}

func newWatcher() *watcher {
	return &watcher{clients: map[string]*watchClient{}, paths: map[string]*pathWatch{}, stat: os.Stat}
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
