package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"time"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/quota"
)

const cleanupWait = 5 * time.Second

var loginCommand = map[string]string{"claude": "claude auth login && exit", "codex": "codex login --device-auth && exit"}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, _ := json.Marshal(v)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

// writeError sends a category only: never a path, an email or the text of an error.
func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

// admin lets only the admin token through; a paired phone's device token is refused here as well as by the scope middleware.
func admin(w http.ResponseWriter, r *http.Request) bool {
	if _, device := devices.PrincipalFrom(r.Context()); device || !devices.IsAdmin(r.Context()) {
		writeError(w, http.StatusForbidden, "admin_only")
		return false
	}
	return true
}

func (m *Module) session() creator {
	svc, _ := m.core.Registry.Get(session.RegistryKey)
	c, _ := svc.(creator)
	return c
}

// find is the account's current entry; an error is a store that cannot be read, not a missing account.
func (m *Module) find(provider, id string) (accounts.Account, bool, error) {
	list, err := m.store.List()
	if err != nil {
		return accounts.Account{}, false, err
	}
	for _, a := range list {
		if a.Provider == provider && a.ID == id {
			return a, true, nil
		}
	}
	return accounts.Account{}, false, nil
}

func (m *Module) handleList(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	list, err := m.store.List()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "list_failed")
		return
	}
	if list == nil {
		list = []accounts.Account{}
	}
	if svc, ok := m.core.Registry.Get(quota.PlansKey); ok { // outside the store's lock: the quota module never calls back
		if p, ok := svc.(interface{ Plans() map[string]string }); ok {
			plans := p.Plans()
			for i := range list {
				if list[i].Plan == "" {
					list[i].Plan = plans[list[i].AccountID]
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": list})
}

func (m *Module) handleCreate(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	var req struct{ Provider string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil {
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	cr := m.session()
	if cr == nil {
		writeError(w, http.StatusServiceUnavailable, "not_ready")
		return
	}
	acc, err := m.store.Create(req.Provider)
	if errors.Is(err, accounts.ErrUnknownProvider) {
		writeError(w, http.StatusBadRequest, "unknown_provider")
		return
	} else if err != nil {
		log.Printf("[accounts] create %s failed", req.Provider)
		writeError(w, http.StatusInternalServerError, "create_failed")
		return
	}
	name := "login-" + acc.Provider + "-" + acc.ID
	info, err := cr.CreateSessionEnv(name, m.home, m.store.EnvFor(acc.Provider, acc.ID))
	if err == nil {
		err = m.tx.SendKeys("="+name+":", loginCommand[acc.Provider])
	}
	if err != nil {
		// a create can fail after new-session made the session: it goes first, and the directory only once tmux says no session is left
		cctx, cancel := context.WithTimeout(context.Background(), cleanupWait) // its own budget: the request may be gone already
		defer cancel()
		if !m.sessionGone(cctx, name) {
			_ = m.tx.KillSession(name)
		}
		if !m.sessionGone(cctx, name) {
			log.Printf("[accounts] login session for %s/%s failed and is still there; the directory stays", acc.Provider, acc.ID)
			writeError(w, http.StatusInternalServerError, "login_session_failed")
			return
		}
		_ = m.store.Remove(acc.Provider, acc.ID)
		log.Printf("[accounts] login session for %s/%s failed", acc.Provider, acc.ID)
		writeError(w, http.StatusInternalServerError, "login_session_failed")
		return
	}
	m.watch(acc, name, info.TmuxID, info.TmuxInstance)
	m.changed("{}")
	writeJSON(w, http.StatusCreated, map[string]any{"account": acc, "session": map[string]string{"code": info.Code}})
}

func (m *Module) handleSelect(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	var req struct{ Provider, ID string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil {
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	switch err := m.store.Select(req.Provider, req.ID); {
	case errors.Is(err, accounts.ErrUnknownProvider):
		writeError(w, http.StatusBadRequest, "unknown_provider")
	case errors.Is(err, accounts.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found")
	case errors.Is(err, accounts.ErrNotLoggedIn):
		writeError(w, http.StatusConflict, "not_logged_in")
	case err != nil:
		writeError(w, http.StatusInternalServerError, "select_failed")
	default:
		m.changed("{}")
		w.WriteHeader(http.StatusNoContent)
	}
}

// handleDelete asks the sessions and removes the directory under one hold on session creation, so no create that already read this
// account's variables is still on its way.
func (m *Module) handleDelete(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	provider, id := r.PathValue("provider"), r.PathValue("id")
	cr := m.session()
	if cr == nil {
		writeError(w, http.StatusServiceUnavailable, "not_ready")
		return
	}
	unlock, err := cr.LockCreates(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "busy")
		return
	}
	defer unlock()
	if id == "default" {
		writeError(w, http.StatusBadRequest, "default_account")
		return
	}
	acc, ok, err := m.find(provider, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "list_failed")
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	n, err := m.sessionsUsing(r.Context(), acc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "sessions_unreadable")
		return
	}
	if n > 0 {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "in_use", "sessions": n})
		return
	}
	if err := m.store.Remove(provider, id); err != nil {
		writeError(w, http.StatusInternalServerError, "remove_failed")
		return
	}
	m.changed("{}")
	w.WriteHeader(http.StatusNoContent)
}

// sessionGone needs both answers: has-session folds an error into "none", and the listing skips a line it cannot parse.
func (m *Module) sessionGone(ctx context.Context, name string) bool {
	if there, err := m.tx.HasSessionContext(ctx, name); err != nil || there {
		return false
	}
	list, err := m.tx.ListSessions(ctx)
	if err != nil {
		return false
	}
	for _, s := range list {
		if s.Name == name {
			return false
		}
	}
	return true
}

func (m *Module) sessionsUsing(ctx context.Context, acc accounts.Account) (int, error) {
	key := map[string]string{"claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}[acc.Provider]
	list, err := m.tx.ListSessions(ctx)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, s := range list {
		v, ok, err := m.tx.SessionEnvValue(s.Name, key)
		if err != nil {
			return 0, err
		}
		if ok && filepath.Clean(v) == filepath.Clean(acc.Dir) {
			n++
		}
	}
	return n, nil
}
