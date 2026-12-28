package session

import (
	"context"
	"sync"
)

// keyedMutex serialises work per key; entries are reference counted so the map does not grow. A third copy of the shape in
// internal/module/fs/keylock.go (the session package may not import fs, and the two others are not exported), with one
// difference: a waiter leaves when its context ends.
type keyedMutex struct {
	mu    sync.Mutex
	locks map[string]*keyedEntry
}

type keyedEntry struct {
	held chan struct{} // capacity 1: a value in it is the lock taken
	refs int
}

// lock waits for key's turn. ok=false: ctx ended first, nothing is held and unlock is nil.
func (k *keyedMutex) lock(ctx context.Context, key string) (unlock func(), ok bool) {
	k.mu.Lock()
	if k.locks == nil {
		k.locks = map[string]*keyedEntry{}
	}
	e := k.locks[key]
	if e == nil {
		e = &keyedEntry{held: make(chan struct{}, 1)}
		k.locks[key] = e
	}
	e.refs++
	k.mu.Unlock()
	drop := func() {
		k.mu.Lock()
		if e.refs--; e.refs == 0 {
			delete(k.locks, key)
		}
		k.mu.Unlock()
	}
	select {
	case e.held <- struct{}{}:
		return func() { <-e.held; drop() }, true
	case <-ctx.Done():
		drop()
		return nil, false
	}
}
