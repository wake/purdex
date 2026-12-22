package git

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
)

var sessionIDRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

var (
	errNotLive     = errors.New("git: session not live")
	errOwnerLookup = errors.New("git: owner lookup failed")
	errRootChanged = errors.New("git: root changed")
	errStaleRev    = errors.New("git: stale rev")
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, _ := json.Marshal(v)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(b)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

// fail is the one place an internal error becomes an HTTP answer (spec 3.6); nothing of git's own output goes into it.
func fail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, context.Canceled):
		// the client is gone
	case errors.Is(err, errRemoteUnsupported):
		writeError(w, http.StatusNotFound, "remote_unsupported")
	case errors.Is(err, errCLIMissing):
		writeError(w, http.StatusServiceUnavailable, "cli_missing")
	case errors.Is(err, errCLIUnauthenticated):
		writeError(w, http.StatusServiceUnavailable, "cli_unauthenticated")
	case errors.Is(err, errRateLimited):
		writeError(w, http.StatusServiceUnavailable, "rate_limited")
	case errors.Is(err, errProviderTimeout):
		writeError(w, http.StatusGatewayTimeout, "provider_timeout")
	case errors.Is(err, errProviderFailed):
		writeError(w, http.StatusBadGateway, "provider_failed")
	case errors.Is(err, errBusy):
		writeError(w, http.StatusServiceUnavailable, "busy")
	case errors.Is(err, errOwnerLookup):
		writeError(w, http.StatusServiceUnavailable, "owner_lookup_failed")
	case errors.Is(err, errNoGit):
		writeError(w, http.StatusServiceUnavailable, "git_unavailable")
	case errors.Is(err, errTimeout), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusGatewayTimeout, "git_timeout")
	case errors.Is(err, errNotLive):
		writeError(w, http.StatusNotFound, "session_not_live")
	case errors.Is(err, errNotRepo):
		writeError(w, http.StatusNotFound, "not_a_repo")
	case errors.Is(err, errNoBase):
		writeError(w, http.StatusConflict, "no_base")
	case errors.Is(err, errRootChanged):
		writeError(w, http.StatusConflict, "root_changed")
	case errors.Is(err, errStaleRev):
		writeError(w, http.StatusConflict, "stale_rev")
	default:
		writeError(w, http.StatusInternalServerError, "git_failed")
	}
}

// ownerCwd is the directory the conversation works in: the newest of its confirmed panes, else its live worker (spec 3.1).
func (m *Module) ownerCwd(ctx context.Context, sid string) (string, error) {
	panes, err := m.panes.ConfirmedOwners(ctx, sid)
	if err != nil {
		return "", errOwnerLookup // not asking the worker: a terminal that may exist must not be answered with the worker's directory
	}
	if len(panes) > 0 {
		best := panes[0]
		for _, p := range panes[1:] {
			if p.LastSeenAt > best.LastSeenAt {
				best = p
			}
		}
		return best.Cwd, nil
	}
	if w := m.worker(); w != nil {
		o, ok, err := w.LiveWorker(ctx, sid)
		if err != nil {
			return "", errOwnerLookup
		}
		if ok && o.Live {
			return o.Cwd, nil
		}
	}
	return "", errNotLive
}

// target validates the provider and the session id; every check comes before any git is started.
func (m *Module) target(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.PathValue("provider") != "claude" {
		writeError(w, http.StatusNotFound, "provider_unsupported")
		return "", false
	}
	sid := r.PathValue("session_id")
	if !sessionIDRe.MatchString(sid) {
		writeError(w, http.StatusBadRequest, "bad_session_id")
		return "", false
	}
	return sid, true
}

// scopeOf is the request's scope, "uncommitted" when it names none.
func scopeOf(w http.ResponseWriter, r *http.Request) (string, bool) {
	scope := r.URL.Query().Get("scope")
	if scope == "" {
		scope = "uncommitted"
	}
	if scope != "uncommitted" && scope != "base" {
		writeError(w, http.StatusBadRequest, "bad_scope")
		return "", false
	}
	return scope, true
}

func (m *Module) handleFile(w http.ResponseWriter, r *http.Request) {
	sid, ok := m.target(w, r)
	if !ok {
		return
	}
	scope, ok := scopeOf(w, r)
	if !ok {
		return
	}
	cwd, err := m.ownerCwd(r.Context(), sid)
	if err != nil {
		fail(w, err)
		return
	}
	q := r.URL.Query()
	v, err := m.file(r.Context(), cwd, scope, q.Get("root"), q.Get("rev"), q.Get("path"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (m *Module) handleStatus(w http.ResponseWriter, r *http.Request) {
	sid, ok := m.target(w, r)
	if !ok {
		return
	}
	scope, ok := scopeOf(w, r)
	if !ok {
		return
	}
	cwd, err := m.ownerCwd(r.Context(), sid)
	if err != nil {
		fail(w, err)
		return
	}
	st, err := m.status(r.Context(), cwd, scope)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (m *Module) handleWorktrees(w http.ResponseWriter, r *http.Request) {
	sid, ok := m.target(w, r)
	if !ok {
		return
	}
	cwd, err := m.ownerCwd(r.Context(), sid)
	if err != nil {
		fail(w, err)
		return
	}
	ws, err := m.worktrees(r.Context(), cwd)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"worktrees": ws})
}
