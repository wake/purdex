package localruns

import (
	"sync"
	"time"

	"github.com/wake/purdex/internal/wwd/worker/locks"
)

// A caller that is refused for a lock asks again every 2 s (testcmd.runWhenFree). The places here make the lock go to the one that came
// first and not to the one whose question comes first after it is free (spec §5.2, #4600).
const (
	// waiterActive is how long a waiter that does not ask holds others back: several of its questions, so that a slow host is not taken
	// for a caller that is gone.
	waiterActive = 15 * time.Second
	// waiterKept is how long a place is there for a waiter that comes back.
	waiterKept = 10 * time.Minute
	// maxWaiters bounds the places. A caller that finds none is treated like one with no name.
	maxWaiters = 256
	// maxWaiterName bounds a name; a longer one is no name.
	maxWaiterName = 64
)

// waiters is who waits for which locks, in the order they were first refused. The zero value is ready to use. mu is held from the
// admission to a slot until the keys are taken or the refusal has its place (register), so that nobody gets in between. Under it the
// service's lock and the lock table's are taken; neither is ever held when this one is.
type waiters struct {
	mu   sync.Mutex
	seq  uint64
	byID map[string]*waiter
}

type waiter struct {
	seq    uint64 // the order; given here and never by the caller
	keys   map[string]struct{}
	seen   time.Time // the last question: says whether it is still there, and nothing about the order
	noSlot bool      // the last answer was "no slot": it could not use the lock now, so it holds nobody back
}

// ahead is the keys of keys that someone who came before id, and is still asking, waits for. A caller with no name, or that found no
// place, is not held back. w.mu is held.
func (w *waiters) ahead(id string, keys []string, now time.Time) []string {
	if id == "" {
		return nil
	}
	w.forget(now)
	me := w.byID[id]
	if me == nil && len(w.byID) >= maxWaiters {
		return nil
	}
	var out []string
	for _, k := range keys {
		for _, o := range w.byID {
			if _, wants := o.keys[k]; wants && o != me && (me == nil || o.seq < me.seq) && !o.noSlot && now.Sub(o.seen) <= waiterActive {
				out = append(out, k)
				break
			}
		}
	}
	return out
}

// refused keeps the place of id, which was told that a lock is busy, or gives it the last one. w.mu is held.
func (w *waiters) refused(id string, keys []string, now time.Time) {
	if id == "" {
		return
	}
	w.forget(now)
	me := w.byID[id]
	if me == nil {
		if len(w.byID) >= maxWaiters {
			return
		}
		if w.byID == nil {
			w.byID = map[string]*waiter{}
		}
		w.seq++
		me = &waiter{seq: w.seq}
		w.byID[id] = me
	}
	me.keys, me.seen, me.noSlot = make(map[string]struct{}, len(keys)), now, false
	for _, k := range keys {
		me.keys[k] = struct{}{}
	}
}

// refusedSlot keeps the place of id, if it has one, without holding anyone back. w.mu is held.
func (w *waiters) refusedSlot(id string, now time.Time) {
	w.forget(now)
	if me := w.byID[id]; me != nil {
		me.seen, me.noSlot = now, true
	}
}

// done gives the place of id up: it has its locks. w.mu is held.
func (w *waiters) done(id string) { delete(w.byID, id) }

// forget drops the places nobody came back for. w.mu is held.
func (w *waiters) forget(now time.Time) {
	for id, o := range w.byID {
		if now.Sub(o.seen) > waiterKept {
			delete(w.byID, id)
		}
	}
}

// waitedFor is the refusal of a run whose keys others came first for: the holders where there are any, else the keys with no holder (they
// are free, and the next one in the line has not asked yet).
func (s *Service) waitedFor(asked, ahead []string) *locks.BusyError {
	if held := s.Locks.Conflicts(asked); len(held) > 0 {
		return &locks.BusyError{Conflicts: held}
	}
	e := &locks.BusyError{}
	for _, k := range ahead {
		e.Conflicts = append(e.Conflicts, locks.Conflict{Key: k})
	}
	return e
}
