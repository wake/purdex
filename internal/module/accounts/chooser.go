package accounts

import (
	"net/http"

	"github.com/wake/purdex/internal/accounts"
)

var agentProvider = map[string]string{"cc": "claude", "codex": "codex"}

// NoteTranscript implements accounts.ConversationNoter. It is called from the hook path: no I/O, no waiting.
func (m *Module) NoteTranscript(agentType, sessionID, path string) {
	provider, ok := agentProvider[agentType]
	if !ok || sessionID == "" || path == "" || m.conv == nil {
		return
	}
	if id, ok := m.store.AccountOfTranscript(provider, path); ok {
		m.conv.note(convRow{sessionID, provider, id})
	}
}

// account is the named account's entry, the default being always there.
func (m *Module) account(provider, id string) (accounts.Account, bool) {
	if provider != "claude" && provider != "codex" {
		return accounts.Account{}, false
	}
	if id == "default" {
		return accounts.Account{ID: id, Provider: provider, LoggedIn: true}, true
	}
	a, ok, err := m.find(provider, id)
	return a, ok && err == nil
}

// EnvForAccount implements accounts.EnvChooser.
func (m *Module) EnvForAccount(provider, id string) ([]string, error) {
	if a, ok := m.account(provider, id); !ok || !a.LoggedIn {
		return nil, accounts.ErrUnavailable
	}
	return m.store.EnvWith(provider, id), nil
}

// EnvForConversation implements accounts.EnvChooser.
func (m *Module) EnvForConversation(sessionID string) []string {
	if m.conv != nil {
		if p, id, ok := m.conv.lookup(sessionID); ok {
			if env, err := m.EnvForAccount(p, id); err == nil {
				return env
			}
		}
	}
	return m.store.Env()
}

func (m *Module) handleConversation(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) || m.conv == nil {
		if m.conv == nil {
			writeError(w, http.StatusNotFound, "not_found")
		}
		return
	}
	if p, id, ok := m.conv.lookup(r.PathValue("session_id")); ok {
		if _, ok := m.account(p, id); ok {
			writeJSON(w, http.StatusOK, map[string]string{"provider": p, "id": id})
			return
		}
	}
	writeError(w, http.StatusNotFound, "not_found")
}
