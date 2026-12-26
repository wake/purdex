// Package accounts keeps the extra Claude and Codex config directories Purdex creates per host (spec §6): each is a
// directory whose shared parts are symlinks back to the default directory, so only the login is its own. Credentials
// are the CLI's business; nothing here reads or writes them.
package accounts

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/wake/purdex/internal/quota"
)

// EnvKey registers an EnvSource in the core service registry.
const EnvKey = "accounts.env"

// EnvSource is what session creation asks for: environment entries (K=V) for the next tmux session.
type EnvSource interface{ SessionEnv() []string }

// ConversationKey registers a ConversationNoter; ChooserKey registers an EnvChooser.
const (
	ConversationKey = "accounts.conversations"
	ChooserKey      = "accounts.chooser"
)

// ConversationNoter hears every hook's transcript path; it must be cheap when nothing is new.
type ConversationNoter interface {
	NoteTranscript(agentType, sessionID, transcriptPath string)
}

type EnvChooser interface {
	// EnvForAccount: the selected accounts' env with this provider's replaced by this account (none for default).
	// ErrUnavailable when it is not a logged-in account.
	EnvForAccount(provider, id string) ([]string, error)
	// EnvForConversation: the account the conversation last ran under, if it still exists; otherwise the selected accounts' env.
	EnvForConversation(sessionID string) []string
}

var (
	ErrUnavailable     = errors.New("accounts: not a logged-in account")
	ErrUnknownProvider = errors.New("accounts: unknown provider")
	ErrNotLoggedIn     = errors.New("accounts: account is not logged in")
	ErrNotFound        = errors.New("accounts: no such account")
	ErrReservedID      = errors.New("accounts: the default account cannot be changed")
	ErrNotDirectory    = errors.New("accounts: the accounts directory is not a plain directory")
	ErrInUse           = errors.New("accounts: a session still uses this account") // returned by the API layer, which sees the sessions
)

const defaultID = "default"

var idPattern = regexp.MustCompile(`^[0-9a-f]{8}$`)

// shared lists what each new directory links back to the default one; only the items that exist there are linked.
var shared = map[string][]string{
	"claude": {"settings.json", "CLAUDE.md", "skills", "plugins", "agents", "commands", "projects", "sessions", "history.jsonl", "file-history", "plans", "notes"},
	"codex":  {"config.toml", "AGENTS.md", "hooks.json", "rules", "skills", "prompts", "plugins", "sessions", "archived_sessions", "history.jsonl"},
}

var providers = []string{"claude", "codex"}

// Account is one config directory. AccountID is the quota account key, for the server's own use.
type Account struct {
	ID        string `json:"id"`
	Provider  string `json:"provider"`
	Email     string `json:"email,omitempty"`
	Plan      string `json:"plan,omitempty"`
	LoggedIn  bool   `json:"logged_in"`
	Selected  bool   `json:"selected"`
	Dir       string `json:"-"`
	AccountID string `json:"-"`
}

type Store struct {
	root, home, hostID string
	mu                 sync.Mutex
}

func New(dataDir, home, hostID string) *Store {
	return &Store{root: filepath.Join(dataDir, "accounts"), home: home, hostID: hostID}
}

func known(provider string) bool { return provider == "claude" || provider == "codex" }

// dir is the only place a path is made: from the provider whitelist and the id pattern, never from caller text.
func (s *Store) dir(provider, id string) (string, error) {
	if !known(provider) {
		return "", ErrUnknownProvider
	}
	switch {
	case id == defaultID:
		return filepath.Join(s.home, "."+provider), nil
	case idPattern.MatchString(id):
		return filepath.Join(s.root, provider, id), nil
	}
	return "", ErrNotFound
}

func (s *Store) Create(provider string) (acc Account, err error) {
	if !known(provider) {
		return Account{}, ErrUnknownProvider
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return Account{}, err
	}
	id := hex.EncodeToString(b[:])
	dir := filepath.Join(s.root, provider, id)
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return Account{}, err
	}
	for _, p := range []string{s.root, filepath.Dir(dir)} { // a link here would put the account outside the root
		if fi, err := os.Lstat(p); err != nil || !fi.IsDir() {
			return Account{}, ErrNotDirectory
		}
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		return Account{}, err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
		}
	}()
	def := filepath.Join(s.home, "."+provider)
	if provider == "claude" { // the agent module reads transcripts under the default projects only: every account's go there
		if err = os.MkdirAll(filepath.Join(def, "projects"), 0o700); err != nil {
			return Account{}, err
		}
	}
	for _, n := range shared[provider] {
		if _, serr := os.Stat(filepath.Join(def, n)); serr != nil {
			continue
		}
		if err = os.Symlink(filepath.Join(def, n), filepath.Join(dir, n)); err != nil {
			return Account{}, err
		}
	}
	if provider == "claude" {
		if err = os.WriteFile(filepath.Join(dir, ".claude.json"), s.claudeJSON(), 0o600); err != nil {
			return Account{}, err
		}
	}
	return Account{ID: id, Provider: provider, Dir: dir}, nil
}

// claudeJSON is the whitelist of ~/.claude.json a new directory starts from; never oauthAccount.
func (s *Store) claudeJSON() []byte {
	out := map[string]any{"hasCompletedOnboarding": true}
	var src struct {
		Theme      json.RawMessage `json:"theme"`
		MCPServers json.RawMessage `json:"mcpServers"`
		Projects   map[string]struct {
			Trust *bool `json:"hasTrustDialogAccepted"`
		} `json:"projects"`
	}
	if b, err := os.ReadFile(filepath.Join(s.home, ".claude.json")); err == nil && json.Unmarshal(b, &src) == nil {
		if src.Theme != nil {
			out["theme"] = src.Theme
		}
		if src.MCPServers != nil {
			out["mcpServers"] = src.MCPServers
		}
		projects := map[string]any{}
		for p, v := range src.Projects {
			if v.Trust != nil {
				projects[p] = map[string]any{"hasTrustDialogAccepted": *v.Trust}
			}
		}
		if len(projects) > 0 {
			out["projects"] = projects
		}
	}
	b, _ := json.Marshal(out)
	return b
}

func (s *Store) read(provider, id string) Account {
	dir, _ := s.dir(provider, id)
	a := Account{ID: id, Provider: provider, Dir: dir}
	var ident quota.Identity
	var err error
	if provider == "claude" {
		ident, err = quota.ClaudeIdentity(s.home, dir, s.hostID)
	} else {
		ident, err = quota.NewCodex(dir, s.hostID).Account()
	}
	if err == nil {
		a.LoggedIn = !quota.IsHostScoped(ident)
		a.Email, a.AccountID = ident.Label, ident.AccountID
	}
	return a
}

// selection is provider → id; absent means default.
func (s *Store) selection() map[string]string {
	sel := map[string]string{}
	if b, err := os.ReadFile(filepath.Join(s.root, "selection.json")); err == nil {
		json.Unmarshal(b, &sel)
	}
	return sel
}

// selected is the account Env and List treat as chosen: the saved one if it is still there and logged in, else default.
func (s *Store) selected(provider string, sel map[string]string) Account {
	if id := sel[provider]; id != "" && id != defaultID && idPattern.MatchString(id) {
		if a := s.read(provider, id); a.LoggedIn {
			if _, err := os.Stat(a.Dir); err == nil {
				return a
			}
		}
	}
	return Account{ID: defaultID, Provider: provider}
}

func (s *Store) List() ([]Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sel := s.selection()
	var out []Account
	for _, p := range providers {
		cur := s.selected(p, sel).ID
		entries, err := os.ReadDir(filepath.Join(s.root, p))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		type dated struct {
			id string
			t  int64
		}
		var ids []dated
		for _, e := range entries {
			if info, err := e.Info(); err == nil && e.IsDir() && idPattern.MatchString(e.Name()) {
				ids = append(ids, dated{e.Name(), info.ModTime().UnixNano()})
			}
		}
		sort.Slice(ids, func(i, j int) bool { return ids[i].t < ids[j].t || ids[i].t == ids[j].t && ids[i].id < ids[j].id })
		for _, id := range append([]dated{{id: defaultID}}, ids...) {
			a := s.read(p, id.id)
			a.Selected = a.ID == cur
			out = append(out, a)
		}
	}
	return out, nil
}

func (s *Store) Select(provider, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.dir(provider, id)
	if err != nil {
		return err
	}
	if id != defaultID {
		if _, err := os.Stat(dir); err != nil {
			return ErrNotFound
		}
		if !s.read(provider, id).LoggedIn {
			return ErrNotLoggedIn
		}
	}
	return s.saveSelection(provider, id)
}

func (s *Store) saveSelection(provider, id string) error {
	sel := s.selection()
	if id == defaultID {
		delete(sel, provider)
	} else {
		sel[provider] = id
	}
	b, _ := json.Marshal(sel)
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.root, "selection-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil { // CreateTemp makes it 0600
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(s.root, "selection.json"))
}

// Remove deletes the directory without following the links in it. Whether a session still uses it is the caller's check.
func (s *Store) Remove(provider, id string) error {
	if id == defaultID && known(provider) {
		return ErrReservedID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.dir(provider, id)
	if err != nil {
		return err
	}
	if _, err := os.Lstat(dir); err != nil {
		return ErrNotFound
	}
	if s.selection()[provider] == id { // first: a failure here leaves the account whole, one after it leaves it unselected
		if err := s.saveSelection(provider, defaultID); err != nil {
			return err
		}
	}
	return os.RemoveAll(dir)
}

func envOf(provider, dir string) []string {
	if provider == "claude" {
		return []string{"CLAUDE_CONFIG_DIR=" + dir, "ANTHROPIC_API_KEY=", "ANTHROPIC_AUTH_TOKEN=", "CLAUDE_CODE_OAUTH_TOKEN="}
	}
	return []string{"CODEX_HOME=" + dir}
}

// Env is what the next tmux session gets: for each provider whose selected account is not the default, its variables.
func (s *Store) Env() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	sel := s.selection()
	var env []string
	for _, p := range providers {
		if a := s.selected(p, sel); a.ID != defaultID {
			env = append(env, envOf(p, a.Dir)...)
		}
	}
	return env
}

// SessionEnv implements EnvSource.
func (s *Store) SessionEnv() []string { return s.Env() }

// EnvFor is the variables of one named account whether or not it is logged in (the login session needs them).
func (s *Store) EnvFor(provider, id string) []string {
	dir, err := s.dir(provider, id)
	if err != nil || id == defaultID {
		return nil
	}
	return envOf(provider, dir)
}

// Dirs is a snapshot of the created accounts' directories; it reads the file system only.
func (s *Store) Dirs(provider string) []string {
	if !known(provider) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, _ := os.ReadDir(filepath.Join(s.root, provider))
	var out []string
	for _, e := range entries {
		if e.IsDir() && idPattern.MatchString(e.Name()) {
			out = append(out, filepath.Join(s.root, provider, e.Name()))
		}
	}
	return out
}

// EnvWith is Env with one provider's account replaced by this one (the default means no variables for it).
func (s *Store) EnvWith(provider, id string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	sel := s.selection()
	var env []string
	for _, p := range providers {
		if p == provider {
			if dir, err := s.dir(p, id); err == nil && id != defaultID {
				env = append(env, envOf(p, dir)...)
			}
		} else if a := s.selected(p, sel); a.ID != defaultID {
			env = append(env, envOf(p, a.Dir)...)
		}
	}
	return env
}

// AccountOfTranscript names the account whose directory a hook's transcript path is under. It never resolves links: the
// shared projects and sessions are links back to the default directory, so a resolved path is always the default's.
func (s *Store) AccountOfTranscript(provider, path string) (string, bool) {
	seg := map[string]string{"claude": "/projects/", "codex": "/sessions/"}[provider]
	i := strings.LastIndex(path, seg)
	if seg == "" || i < 0 {
		return "", false
	}
	dir := filepath.Clean(path[:i])
	if def, err := s.dir(provider, defaultID); err == nil && dir == filepath.Clean(def) {
		return defaultID, true
	}
	if filepath.Dir(dir) == filepath.Join(s.root, provider) && idPattern.MatchString(filepath.Base(dir)) {
		return filepath.Base(dir), true
	}
	return "", false
}
