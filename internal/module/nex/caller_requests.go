package nex

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
)

const (
	// callerMaxRequests is how many requests a caller can have open, its streams not counted (caller token spec §8.5).
	callerMaxRequests = 4
	// callerWriteTime is how long a client has to take an answer.
	callerWriteTime = 30 * time.Second
	// callerEngineTime is how long a request waits for the engine.
	callerEngineTime = 10 * time.Second
)

// callerRequests counts the open requests by caller. The zero value is ready.
type callerRequests struct {
	mu   sync.Mutex
	open map[string]int
}

// enter counts a request in. False when the caller has as many as it may, and that is answered.
func (c *callerRequests) enter(w http.ResponseWriter, r *http.Request) (leave func(), ok bool) {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.open[p.ID] >= callerMaxRequests {
		callerError(w, http.StatusTooManyRequests, "too_many_requests")
		return nil, false
	}
	if c.open == nil {
		c.open = map[string]int{}
	}
	c.open[p.ID]++
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.open[p.ID]--; c.open[p.ID] == 0 {
			delete(c.open, p.ID)
		}
	}, true
}

// limited is next as one of the few requests counted here. It is open until the client has the answer, if next has given one.
func (c *callerRequests) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		leave, ok := c.enter(w, r)
		if !ok {
			return
		}
		defer leave()
		next(w, r)
		if a, ok := w.(*callerAnswer); ok && a.status != 0 {
			_ = http.NewResponseController(w).Flush()
		}
	}
}

// inSlot runs fn when no other read does in that slot, for all callers together: the engine's database has one connection, a list counts every
// event there is, and a page is held in memory. False when fn has not ended well in time, and that is answered; what fn sets is then
// not to be looked at, since it may still run. The slot is free only once fn has ended, however long that takes. Nothing is sent to
// a client while it is held, so a slow one does not keep it.
func (g *callerGateway) inSlot(w http.ResponseWriter, r *http.Request, slot chan struct{}, fn func(context.Context)) bool {
	ok, ref := g.slotted(r, slot, fn)
	if ref != nil {
		ref.write(w)
	}
	return ok
}

// slotted is inSlot for one that does not answer yet. Neither ok nor a refusal: the client is gone.
func (g *callerGateway) slotted(r *http.Request, slot chan struct{}, fn func(context.Context)) (bool, *refusal) {
	busy := &refusal{Status: http.StatusServiceUnavailable, Code: "nex_busy"}
	select {
	case slot <- struct{}{}:
	case <-time.After(g.m.listSlotWait()):
		return false, busy
	case <-r.Context().Done():
		return false, nil
	}
	ctx, cancel := context.WithTimeout(r.Context(), g.m.callerEngineLimit())
	defer cancel()
	ended := make(chan bool, 1)
	go func() {
		ok := false
		defer func() {
			_ = recover() // nothing above this would, and the daemon would end
			<-slot
			ended <- ok
		}()
		fn(ctx)
		ok = true
	}()
	ok := false
	select {
	case ok = <-ended:
	case <-ctx.Done():
	}
	switch {
	case r.Context().Err() != nil:
		return false, nil
	case ctx.Err() != nil:
		g.log(r, "the engine took too long")
		return false, busy
	case !ok:
		g.log(r, "the engine panicked")
		return false, &refusal{Status: http.StatusInternalServerError, Code: "engine_error"}
	}
	return true, nil
}

func (m *Module) callerWriteLimit() time.Duration {
	if m.callerWriteWait > 0 {
		return m.callerWriteWait
	}
	return callerWriteTime
}

func (m *Module) callerEngineLimit() time.Duration {
	if m.callerEngineWait > 0 {
		return m.callerEngineWait
	}
	return callerEngineTime
}
