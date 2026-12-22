package git

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
)

const (
	maxGH       = 2 // gh processes at the same time
	ghSlotWait  = 5 * time.Second
	reviewTTL   = 60 * time.Second
	reviewMax   = 64
	rateBackoff = 15 * time.Minute // gh does not hand over Retry-After, so the pause is a fixed time
)

var errRemoteUnsupported = errors.New("git: origin is not on github.com")

// reviewEntry is one (owner/repo, branch) lookup: running until done is closed, then kept until expires.
type reviewEntry struct {
	done    chan struct{}
	res     *Review
	err     error
	expires time.Time
}

// review answers for the conversation's branch: origin and branch are read under a git slot, which is let go before gh runs
// (a stuck network call must not hold the git slots). One lookup per owner/repo+branch at a time, kept for reviewTTL, errors too.
func (m *Module) review(ctx context.Context, cwd string) (*Review, error) {
	rctx, done, err := m.begin(ctx)
	if err != nil {
		return nil, err
	}
	rp, err := m.r.openRepo(rctx, cwd)
	var ri remoteInfo
	if err == nil {
		ri, err = m.r.remote(rctx, rp)
	}
	done()
	switch {
	case errors.Is(err, errNoRemote):
		return nil, errRemoteUnsupported
	case err != nil:
		return nil, err
	case ri.host != "github.com":
		return nil, errRemoteUnsupported
	case ri.branch == "":
		return &Review{Provider: "github"}, nil
	}
	key := ri.owner + "/" + ri.repo + "\x00" + ri.branch

	m.mu.Lock()
	now := m.now()
	for k, e := range m.reviews {
		if isDone(e) && !now.Before(e.expires) {
			delete(m.reviews, k)
		}
	}
	e := m.reviews[key]
	if e == nil {
		if now.Before(m.limitedUntil) {
			m.mu.Unlock()
			return nil, errRateLimited
		}
		for len(m.reviews) >= m.reviewMax {
			if !m.evictOne() { // every one of them still runs
				m.mu.Unlock()
				return nil, errBusy
			}
		}
		e = &reviewEntry{done: make(chan struct{})}
		m.reviews[key] = e
		go m.runReview(e, ri)
	}
	m.mu.Unlock()
	select {
	case <-e.done:
		return e.res, e.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func isDone(e *reviewEntry) bool {
	select {
	case <-e.done:
		return true
	default:
		return false
	}
}

// evictOne drops the finished entry that expires first; false when every entry is still running. Called with m.mu held.
func (m *Module) evictOne() bool {
	var oldK string
	var old *reviewEntry
	for k, e := range m.reviews {
		if isDone(e) && (old == nil || e.expires.Before(old.expires)) {
			oldK, old = k, e
		}
	}
	if old != nil {
		delete(m.reviews, oldK)
	}
	return old != nil
}

// runReview runs gh on its own context: a caller that goes away does not fail the others waiting on the same entry.
func (m *Module) runReview(e *reviewEntry, ri remoteInfo) {
	defer close(e.done)
	t := time.NewTimer(m.ghWait)
	defer t.Stop()
	select {
	case m.ghSem <- struct{}{}:
		defer func() { <-m.ghSem }()
		e.res, e.err = m.gh.review(context.Background(), ri.owner, ri.repo, ri.branch)
	case <-t.C:
		e.err = errBusy
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if errors.Is(e.err, errBusy) { // not a verdict about the branch: left already expired, so the next ask tries again
		return
	}
	e.expires = now.Add(reviewTTL)
	// shortcut: the pause starts here, once the lookup is back, so the other gh process that may be running (maxGH) or
	// starting in this instant is not stopped. Start gh under a lock shared with this line if one more call under a limit matters.
	if errors.Is(e.err, errRateLimited) && !now.Before(m.limitedUntil) { // a lookup the pause itself stopped does not push it back
		m.limitedUntil = now.Add(rateBackoff)
	}
}

// ghPaused is asked before every gh process (ghRunner.paused): the limit may have come while a lookup waited for its slot,
// or between its two queries.
func (m *Module) ghPaused() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.now().Before(m.limitedUntil)
}

// adminOnly: a device, a one-time ticket and a host principal are not the admin. (Same rule as the jobs and pool modules' control routes.)
func adminOnly(w http.ResponseWriter, r *http.Request) bool {
	if _, isDevice := devices.PrincipalFrom(r.Context()); isDevice || !devices.IsAdmin(r.Context()) {
		writeError(w, http.StatusForbidden, "forbidden")
		return false
	}
	if p, ok := middleware.PrincipalFrom(r.Context()); ok && p.Kind != middleware.PrincipalAdmin {
		writeError(w, http.StatusForbidden, "forbidden")
		return false
	}
	return true
}

func (m *Module) handleReview(w http.ResponseWriter, r *http.Request) {
	if !adminOnly(w, r) {
		return
	}
	sid, ok := m.target(w, r)
	if !ok {
		return
	}
	cwd, err := m.ownerCwd(r.Context(), sid)
	if err != nil {
		fail(w, err)
		return
	}
	rv, err := m.review(r.Context(), cwd)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rv)
}
