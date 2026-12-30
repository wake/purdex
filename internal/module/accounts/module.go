// Package accounts is the HTTP side of the extra Claude and Codex logins (spec §6): list, create (with the tmux session the user
// logs in on), select and remove. The directories themselves are internal/accounts. A store that cannot be made turns the module
// off (no route, no capability) and the daemon goes on, like the quota module. Logs say provider, id and a category, never an email.
package accounts

import (
	"context"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/tmux"
)

const eventName = "accounts.changed"

// creator is the part of the session module this one needs (found in the registry at the time of use).
type creator interface {
	CreateSessionEnv(name, cwd string, env []string) (*session.SessionInfo, error)
	LockCreates(ctx context.Context) (unlock func(), err error)
}

// Keychain reads one keychain item; nil means no keychain.
type Keychain func(ctx context.Context, service string) ([]byte, error)

type Module struct {
	home     string
	tx       tmux.Executor
	keychain Keychain
	every    time.Duration // how often a login is looked at
	core     *core.Core
	store    *accounts.Store
	conv     *conversations
	ready    bool
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup
}

func New(home string, tx tmux.Executor, keychain Keychain) *Module {
	return &Module{home: home, tx: tx, keychain: keychain, every: 2 * time.Second}
}

func (m *Module) Name() string           { return "accounts" }
func (m *Module) Dependencies() []string { return nil }

func (m *Module) Init(c *core.Core) error {
	m.core = c
	c.CfgMu.RLock()
	dataDir, hostID := c.Cfg.DataDir, c.Cfg.HostID
	c.CfgMu.RUnlock()
	if err := os.MkdirAll(filepath.Join(dataDir, "accounts"), 0o700); err != nil {
		log.Printf("[accounts] disabled: cannot make the directory")
		return nil
	}
	m.store = accounts.New(dataDir, m.home, hostID)
	m.ctx, m.cancel = context.WithCancel(context.Background())
	m.ready = true
	c.Registry.Register(accounts.EnvKey, m.store)
	if conv, err := openConversations(filepath.Join(dataDir, "accounts", "conversations.db")); err != nil {
		log.Printf("[accounts] conversations are not recorded: %v", err)
	} else {
		if convWriteSeam != nil {
			conv.write = convWriteSeam(conv.write)
		}
		m.conv = conv
		conv.start()
		c.Registry.Register(accounts.ConversationKey, m)
		c.Registry.Register(accounts.ChooserKey, m) // without the records a named start would work but a conversation's own could not: neither is offered

	}
	return nil
}

func (m *Module) Status() map[string]any {
	return map[string]any{"ready": m.ready, "conversations": m.conv != nil}
}

func (m *Module) Start(context.Context) error { return nil }

// Stop ends the login watchers.
func (m *Module) Stop(context.Context) error {
	if m.conv != nil {
		m.conv.close()
	}
	if m.cancel != nil {
		m.cancel()
		m.wg.Wait()
	}
	return nil
}

func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	if !m.ready {
		return
	}
	mux.HandleFunc("GET /api/accounts", m.handleList)
	mux.HandleFunc("POST /api/accounts", m.handleCreate)
	mux.HandleFunc("PUT /api/accounts/selection", m.handleSelect)
	mux.HandleFunc("GET /api/accounts/conversation/{session_id}", m.handleConversation)
	mux.HandleFunc("DELETE /api/accounts/{provider}/{id}", m.handleDelete)
}

func (m *Module) changed(payload string) { m.core.Events.Broadcast("", eventName, payload) }
