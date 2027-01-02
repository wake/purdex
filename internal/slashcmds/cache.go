package slashcmds

import (
	"context"
	"fmt"
	"sync"
	"time"
)

const (
	cacheTTL  = 10 * time.Minute
	cacheMax  = 64
	cacheWait = 15 * time.Second // queueing and asking together
)

// Cache remembers the answers of Query by (cwd, sources), and runs one query at a time. The zero value works.
// An Answer it returns is shared: callers must not change it.
type Cache struct {
	Query func(context.Context, Options) (Answer, error) // nil: Query
	Now   func() time.Time                               // tests step it
	Limit time.Duration                                  // tests shorten cacheWait

	mu      sync.Mutex
	entries map[cacheKey]cacheEntry
	flights map[cacheKey]*flight
	slot    chan struct{} // one query process at a time
}

type cacheKey struct{ cwd, sources string }

type cacheEntry struct {
	at     time.Time
	answer Answer
}

type flight struct {
	done   chan struct{}
	answer Answer
	err    error
}

func (c *Cache) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// Get answers from the cache, or joins the one query of this key. The query runs under life (the owner's lifetime, nil:
// none), not ctx, so a caller that leaves does not fail the others; each waits only as long as its ctx allows. A failure
// reaches those waiting and is not kept.
func (c *Cache) Get(ctx, life context.Context, o Options) (Answer, error) {
	key := cacheKey{o.Cwd, o.Sources}
	c.mu.Lock()
	if e, ok := c.entries[key]; ok && c.now().Sub(e.at) < cacheTTL {
		c.mu.Unlock()
		return e.answer, nil
	}
	f, running := c.flights[key]
	if !running {
		if c.flights == nil {
			c.flights, c.entries = map[cacheKey]*flight{}, map[cacheKey]cacheEntry{}
			c.slot = make(chan struct{}, 1)
		}
		f = &flight{done: make(chan struct{})}
		c.flights[key] = f
		go c.fetch(life, key, o, f)
	}
	c.mu.Unlock()
	select {
	case <-f.done:
		return f.answer, f.err
	case <-ctx.Done():
		return Answer{}, ctx.Err()
	}
}

func (c *Cache) fetch(life context.Context, key cacheKey, o Options, f *flight) {
	limit, query := c.Limit, c.Query
	if limit == 0 {
		limit = cacheWait
	}
	if query == nil {
		query = Query
	}
	if life == nil {
		life = context.Background()
	}
	ctx, cancel := context.WithTimeout(life, limit)
	defer cancel()
	select {
	case c.slot <- struct{}{}:
		if f.err = ctx.Err(); f.err == nil { // the slot and the end can be ready together
			f.answer, f.err = query(ctx, o)
		}
		<-c.slot
	case <-ctx.Done():
		f.err = fmt.Errorf("slash command query: queued: %w", ctx.Err())
	}
	c.mu.Lock()
	delete(c.flights, key)
	if f.err == nil {
		c.put(key, f.answer)
	}
	c.mu.Unlock()
	close(f.done)
}

// put stores an answer, dropping the oldest one when full. c.mu is held.
func (c *Cache) put(key cacheKey, a Answer) {
	if _, ok := c.entries[key]; !ok && len(c.entries) >= cacheMax {
		var oldest cacheKey
		var at time.Time
		for k, e := range c.entries {
			if at.IsZero() || e.at.Before(at) {
				oldest, at = k, e.at
			}
		}
		delete(c.entries, oldest)
	}
	c.entries[key] = cacheEntry{at: c.now(), answer: a}
}
