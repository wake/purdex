package git

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
)

const (
	maxGH       = 2 // gh and tea lookups at the same time
	ghSlotWait  = 5 * time.Second
	reviewTTL   = 60 * time.Second
	reviewMax   = 64
	rateBackoff = 15 * time.Minute // gh does not hand over Retry-After, so its pause is a fixed time; tea's without one too
)

var errRemoteUnsupported = errors.New("git: origin is not a supported host")

// reviewEntry is one lookup (kind, owner/repo, branch): running until done is closed, then kept until expires.
type reviewEntry struct {
	done    chan struct{}
	res     any
	err     error
	expires time.Time
}

// locate reads origin and the branch under a git slot, which is let go before gh or tea runs (a stuck network call must not
// hold the git slots), and names the provider. A detached HEAD comes back with an empty branch.
func (m *Module) locate(ctx context.Context, cwd string) (remoteInfo, error) {
	rctx, done, err := m.begin(ctx)
	if err != nil {
		return remoteInfo{}, err
	}
	rp, err := m.r.openRepo(rctx, cwd)
	var ri remoteInfo
	if err == nil {
		ri, err = m.r.remote(rctx, rp)
	}
	done()
	switch {
	case errors.Is(err, errNoRemote):
		return remoteInfo{}, errRemoteUnsupported
	case err != nil:
		return remoteInfo{}, err
	case ri.host == "github.com":
		ri.provider = "github"
		return ri, nil
	}
	login, ok := m.tea.login(ctx, ri)
	if !ok {
		return remoteInfo{}, errRemoteUnsupported
	}
	ri.provider, ri.login = "gitea", login
	return ri, nil
}

// review answers for the conversation's branch.
func (m *Module) review(ctx context.Context, cwd string) (*Review, error) {
	ri, err := m.locate(ctx, cwd)
	if err != nil {
		return nil, err
	}
	if ri.branch == "" {
		return &Review{Provider: ri.provider}, nil
	}
	return m.pullRequest(ctx, ri)
}

func (m *Module) pullRequest(ctx context.Context, ri remoteInfo) (*Review, error) {
	v, err := m.cached(ctx, ri, "review", func() (any, error) {
		if ri.provider == "gitea" {
			return m.tea.review(context.Background(), ri.login, ri.owner, ri.repo, ri.branch)
		}
		return m.gh.review(context.Background(), ri.owner, ri.repo, ri.branch)
	})
	if err != nil {
		return nil, err
	}
	rv := *v.(*Review) // a copy: the cached one is shared
	rv.Branch = ri.branch
	return &rv, nil
}

// server is the one a lookup asks, what its pause and allowance are kept under: for Gitea the login's url, so an ssh and an
// https origin, and another account, are the same.
func (ri remoteInfo) server() string {
	if ri.provider == "gitea" {
		return ri.login.base
	}
	return githubServer
}

// cached runs fn once per server+login+kind+owner/repo+branch at a time under a slot gh and tea share, and keeps the answer for
// reviewTTL, errors too.
func (m *Module) cached(ctx context.Context, ri remoteInfo, kind string, fn func() (any, error)) (any, error) {
	key := strings.Join([]string{ri.provider, ri.server(), ri.login.name, kind, ri.owner + "/" + ri.repo, ri.branch}, "\x00")

	m.mu.Lock()
	now := m.now()
	for k, e := range m.reviews {
		if isDone(e) && !now.Before(e.expires) {
			delete(m.reviews, k)
		}
	}
	e := m.reviews[key]
	if e == nil {
		if err := ctx.Err(); err != nil { // the caller left while origin or the logins were read: no lookup, no slot
			m.mu.Unlock()
			return nil, err
		}
		if m.gate.admit(ri.server(), 0) != nil { // paused: answered at once, not queued for a slot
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
		go m.runReview(e, fn)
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

// runReview runs the lookup on its own context: a caller that goes away does not fail the others waiting on the same entry.
func (m *Module) runReview(e *reviewEntry, fn func() (any, error)) {
	defer close(e.done)
	t := time.NewTimer(m.ghWait)
	defer t.Stop()
	select {
	case m.ghSem <- struct{}{}:
		defer func() { <-m.ghSem }()
		e.res, e.err = fn()
	case <-t.C:
		e.err = errBusy
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if errors.Is(e.err, errBusy) { // not a verdict about the branch: left already expired, so the next ask tries again
		return
	}
	e.expires = m.now().Add(reviewTTL)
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

// adminCwd is what both routes start with: the admin token, the conversation's address, and where it works.
func (m *Module) adminCwd(w http.ResponseWriter, r *http.Request) (string, bool) {
	if !adminOnly(w, r) {
		return "", false
	}
	sid, ok := m.target(w, r)
	if !ok {
		return "", false
	}
	cwd, err := m.ownerCwd(r.Context(), sid)
	if err != nil {
		fail(w, err)
		return "", false
	}
	return cwd, true
}

func (m *Module) handleReview(w http.ResponseWriter, r *http.Request) {
	cwd, ok := m.adminCwd(w, r)
	if !ok {
		return
	}
	rv, err := m.review(r.Context(), cwd)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rv)
}

func (m *Module) handleFeedback(w http.ResponseWriter, r *http.Request) {
	cwd, ok := m.adminCwd(w, r)
	if !ok {
		return
	}
	fb, err := m.feedback(r.Context(), cwd)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, fb)
}
