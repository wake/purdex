package nex

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"strconv"
	"time"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
	"lab.protype.tw/wake/nexen/store"
)

// refusal is why a caller's request is not done.
type refusal struct {
	Status     int
	Code       string
	RetryAfter time.Duration  // when it is worth asking again, if that is known
	Detail     map[string]any // the daemon's own numbers
}

func (ref *refusal) write(w http.ResponseWriter) {
	if ref.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int((ref.RetryAfter+time.Second-1)/time.Second)))
	}
	if len(ref.Detail) == 0 {
		callerError(w, ref.Status, ref.Code)
		return
	}
	if a, ok := w.(*callerAnswer); ok {
		a.code = ref.Code
	}
	body := map[string]any{"error": ref.Code, "code": ref.Code}
	maps.Copy(body, ref.Detail)
	b, _ := json.Marshal(body)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(ref.Status)
	_, _ = w.Write(b)
}

// callerTime is the callers' clock, the database's too.
func (m *Module) callerTime() time.Time {
	if m.callerNow != nil {
		return m.callerNow()
	}
	return time.Now()
}

// lockCaller waits until nothing else is being started for the caller, or ctx ends. The lock is held from before the limits are looked
// at until the engine has answered, so of two requests for the last place one gets it.
func (m *Module) lockCaller(ctx context.Context, callerID string) (unlock func(), err error) {
	v, _ := m.callerLocks.LoadOrStore(callerID, make(chan struct{}, 1)) // kept: there are as many as callers, and as executions that were stopped
	lock := v.(chan struct{})
	select {
	case lock <- struct{}{}:
		if err := ctx.Err(); err != nil { // both were ready
			<-lock
			return nil, err
		}
		return func() { <-lock }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// tryCallerLock is lockCaller without waiting.
func (m *Module) tryCallerLock(id string) (unlock func(), ok bool) {
	v, _ := m.callerLocks.LoadOrStore(id, make(chan struct{}, 1))
	lock := v.(chan struct{})
	select {
	case lock <- struct{}{}:
		return func() { <-lock }, true
	default:
		return nil, false
	}
}

// validCaller is the caller as it is now: it may have been revoked while the request waited for the lock.
func (m *Module) validCaller(callerID, action string) (callerdb.Caller, *refusal) {
	c, err := m.callers.Get(callerID)
	switch {
	case errors.Is(err, callerdb.ErrNotFound) || err == nil && c.RevokedAt != 0:
		return c, &refusal{Status: http.StatusUnauthorized, Code: "unauthorized"}
	case err != nil:
		m.logf("nex: caller %s: %s: reading the caller failed", callerID, action)
		return c, &refusal{Status: http.StatusServiceUnavailable, Code: "nex_unavailable"}
	}
	return c, nil
}

// admitTurn says whether the caller may start a turn now, and writes it down if so (caller token spec §8). It needs the caller's lock.
// What cannot be read or written does not let a turn through. Neither an id nor a refusal: the client is gone.
func (g *callerGateway) admitTurn(r *http.Request, c callerdb.Caller, action, execID string) (auditID int64, ref *refusal) {
	m, callerID := g.m, c.ID
	now := m.callerTime()
	turns, oldest, err := m.callers.TurnsSince(callerID, now.Add(-time.Hour)) // first: it costs less than asking what runs
	if err != nil {
		return 0, m.auditFailed(callerID, action, err)
	}
	if turns >= c.MaxTurnsPerHour {
		// a clock that was set back has turns in the future, which count
		retry := min(max(oldest.Add(time.Hour).Sub(now), time.Second), time.Hour)
		return 0, &refusal{Status: http.StatusTooManyRequests, Code: "caller_rate_limited", RetryAfter: retry}
	}
	running, more := 0, false
	if ok, ref := g.slotted(r, g.slot, func(ctx context.Context) { running, more, err = m.callerRunning(ctx, callerID) }); !ok {
		return 0, ref
	}
	if err != nil {
		m.logf("nex: caller %s: %s: counting what runs failed", callerID, action)
		return 0, &refusal{Status: http.StatusServiceUnavailable, Code: "nex_unavailable"}
	}
	if more || running >= c.MaxRunning {
		return 0, &refusal{Status: http.StatusTooManyRequests, Code: "caller_busy", Detail: map[string]any{"limit": c.MaxRunning, "running": running}}
	}
	auditID, err = m.callers.Begin(callerdb.Entry{CallerID: callerID, CallerName: c.Name, Action: action, ExecutionID: execID, Turn: true})
	if err != nil {
		return 0, m.auditFailed(callerID, action, err)
	}
	return auditID, nil
}

func (m *Module) auditFailed(callerID, action string, err error) *refusal {
	m.logf("nex: caller %s: %s: the audit failed: %v", callerID, action, err) // the store's errors carry no content
	return &refusal{Status: http.StatusServiceUnavailable, Code: "audit_unavailable"}
}

// callerRunning is how many of the caller's executions are queued or running, whoever started the turn, and whether there are more
// than a page of them: those cannot be counted while they start and end. The label narrows what is read; who made a row decides. The
// queued ones are read first, so that one which starts in between is not missed. One that ends in between is still counted: the
// caller is told to come back a moment too long.
func (m *Module) callerRunning(ctx context.Context, callerID string) (n int, more bool, err error) {
	self, ids := callerPrincipal(m.opts.Config.HostID, callerID), map[string]bool{}
	for _, state := range []store.State{store.StateQueued, store.StateRunning} {
		page, err := m.sys.store.List(ctx, store.ListOptions{State: state, IncludeArchived: true,
			Labels: map[string]string{callerLabel: callerID}, Limit: store.MaxPageSize})
		if err != nil {
			return 0, false, err
		}
		for _, e := range page.Items {
			if e.PrincipalID == self {
				ids[e.ID] = true
			}
		}
		more = more || page.NextCursor != ""
	}
	return len(ids), more, nil
}
