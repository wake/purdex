package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/quota"
	"github.com/wake/purdex/internal/tmux"
)

const (
	fakeHeader = "FAKE-HEADER-do-not-leak"
	fakeToken  = "FAKE-TOKEN-do-not-leak"
)

// fakeSessions stands in for the session module over the fake tmux: it makes the session with the env it is given.
type fakeSessions struct {
	tx        *tmux.FakeExecutor
	mu        sync.Mutex
	failNew   bool
	failAfter bool // the session is made, then the create reports an error (a later step of it failed)
}

func (f *fakeSessions) CreateSessionEnv(name, cwd string, env []string) (*session.SessionInfo, error) {
	if f.failNew {
		return nil, fmt.Errorf("new-session failed in %s", cwd)
	}
	if err := f.tx.NewSessionContext(context.Background(), name, cwd, env...); err != nil {
		return nil, err
	}
	if f.failAfter {
		return nil, fmt.Errorf("meta write failed")
	}
	list, _ := f.tx.ListSessions(context.Background())
	for _, s := range list {
		if s.Name == name {
			return &session.SessionInfo{Code: "code-" + name, Name: name, TmuxID: s.ID, TmuxInstance: f.tx.Instance()}, nil
		}
	}
	return nil, fmt.Errorf("gone")
}

func (f *fakeSessions) LockCreates(ctx context.Context) (func(), error) {
	f.mu.Lock()
	return f.mu.Unlock, nil
}

type env struct {
	m    *Module
	home string
	data string
	tx   *tmux.FakeExecutor
	ses  *fakeSessions
	sub  *core.EventSubscriber
	logs *syncBuf
}

func newEnv(t *testing.T, keychain Keychain) *env {
	t.Helper()
	home := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(home, ".claude.json"),
		[]byte(`{"mcpServers":{"x":{"headers":{"Authorization":"`+fakeHeader+`"}}}}`), 0o600))
	data := t.TempDir()
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: data, Token: "t", HostID: "h"}})
	tx := tmux.NewFakeExecutor()
	tx.SetInstance("i1")
	ses := &fakeSessions{tx: tx}
	c.Registry.Register(session.RegistryKey, ses)
	m := New(home, tx, keychain)
	m.every = 5 * time.Millisecond
	require.NoError(t, m.Init(c))
	logs := &syncBuf{}
	logOut := captureLog(logs)
	t.Cleanup(func() { m.Stop(context.Background()); logOut() })
	return &env{m: m, home: home, data: data, tx: tx, ses: ses, sub: c.Events.AddTestSubscriber(), logs: logs}
}

func (e *env) call(method, path, body string, ctx func(context.Context) context.Context) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if ctx == nil {
		ctx = devices.WithAdmin
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req.WithContext(ctx(req.Context())))
	return rec
}

func (e *env) loginAs(provider, id, uuid string) {
	dir := filepath.Join(e.data, "accounts", provider, id)
	if provider == "claude" {
		os.WriteFile(filepath.Join(dir, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"`+uuid+`","organizationUuid":"o","emailAddress":"`+uuid+`@example.com"}}`), 0o600)
		os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"`+fakeToken+`","expiresAt":4102444800000}}`), 0o600)
	}
}

func create(t *testing.T, e *env, provider string) (id string, rec *httptest.ResponseRecorder) {
	rec = e.call("POST", "/api/accounts", `{"provider":"`+provider+`"}`, nil)
	var out struct{ Account struct{ ID string } }
	json.Unmarshal(rec.Body.Bytes(), &out)
	return out.Account.ID, rec
}

func TestRoutes_RefuseDeviceAndNonAdmin(t *testing.T) {
	e := newEnv(t, nil)
	for _, r := range [][2]string{{"GET", "/api/accounts"}, {"POST", "/api/accounts"}, {"PUT", "/api/accounts/selection"}, {"DELETE", "/api/accounts/claude/0a1b2c3d"}} {
		dev := e.call(r[0], r[1], `{}`, func(c context.Context) context.Context {
			return devices.WithPrincipal(devices.WithAdmin(c), devices.Principal{ID: "d_aaaaaaaaaaaa"})
		})
		assert.Equal(t, 403, dev.Code, r)
		anon := e.call(r[0], r[1], `{}`, func(c context.Context) context.Context { return c })
		assert.Equal(t, 403, anon.Code, r)
	}
}

func TestCreate_SessionEnvKeysAndResponse(t *testing.T) {
	e := newEnv(t, nil)
	id, rec := create(t, e, "claude")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var out struct {
		Account map[string]any
		Session map[string]string
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "code-login-claude-"+id, out.Session["code"])
	assert.Equal(t, "claude", out.Account["provider"])
	assert.NotContains(t, out.Account, "Dir")
	assert.NotContains(t, out.Account, "AccountID")
	dir := filepath.Join(e.data, "accounts", "claude", id)
	v, ok, _ := e.tx.SessionEnvValue("login-claude-"+id, "CLAUDE_CONFIG_DIR")
	assert.True(t, ok)
	assert.Equal(t, dir, v)
	require.Len(t, e.tx.KeysSent(), 1)
	assert.Equal(t, "claude auth login && exit", e.tx.KeysSent()[0].Keys)

	cid, rec := create(t, e, "codex")
	require.Equal(t, 201, rec.Code)
	assert.Equal(t, "codex login --device-auth && exit", e.tx.KeysSent()[1].Keys)
	v, _, _ = e.tx.SessionEnvValue("login-codex-"+cid, "CODEX_HOME")
	assert.Equal(t, filepath.Join(e.data, "accounts", "codex", cid), v)

	assert.Equal(t, 400, e.call("POST", "/api/accounts", `{"provider":"grok"}`, nil).Code)
	assert.Equal(t, 400, e.call("POST", "/api/accounts", `nope`, nil).Code)
}

func TestCreate_SessionFailureRemovesDirectory(t *testing.T) {
	e := newEnv(t, nil)
	e.ses.failNew = true
	rec := e.call("POST", "/api/accounts", `{"provider":"claude"}`, nil)
	assert.Equal(t, 500, rec.Code)
	assert.JSONEq(t, `{"error":"login_session_failed"}`, rec.Body.String())
	entries, _ := os.ReadDir(filepath.Join(e.data, "accounts", "claude"))
	assert.Empty(t, entries)
}

func TestList_ExactlySixFields(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.loginAs("claude", id, "u1")
	rec := e.call("GET", "/api/accounts", "", nil)
	require.Equal(t, 200, rec.Code)
	var out struct{ Accounts []map[string]any }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out.Accounts, 3) // claude default + new, codex default
	for _, a := range out.Accounts {
		for k := range a {
			assert.Contains(t, []string{"id", "provider", "email", "plan", "logged_in", "selected"}, k)
		}
		assert.Contains(t, a, "logged_in")
		assert.Contains(t, a, "selected")
	}
	assert.Equal(t, true, out.Accounts[1]["logged_in"])
	assert.Equal(t, "u1@example.com", out.Accounts[1]["email"])
}

func TestSelect_Codes(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	put := func(body string) int { return e.call("PUT", "/api/accounts/selection", body, nil).Code }
	assert.Equal(t, 409, put(`{"provider":"claude","id":"`+id+`"}`))
	e.loginAs("claude", id, "u1")
	assert.Equal(t, 204, put(`{"provider":"claude","id":"`+id+`"}`))
	assert.Equal(t, 404, put(`{"provider":"claude","id":"00000000"}`))
	assert.Equal(t, 400, put(`{"provider":"grok","id":"default"}`))
	assert.Equal(t, 204, put(`{"provider":"claude","id":"default"}`))
}

func TestDelete_InUseKeepsDirectory(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	dir := filepath.Join(e.data, "accounts", "claude", id)
	rec := e.call("DELETE", "/api/accounts/claude/"+id, "", nil) // the login session itself uses it
	assert.Equal(t, 409, rec.Code)
	assert.JSONEq(t, `{"error":"in_use","sessions":1}`, rec.Body.String())
	assert.DirExists(t, dir)
	require.NoError(t, e.tx.KillSession("login-claude-"+id))
	assert.Equal(t, 204, e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Code)
	assert.NoDirExists(t, dir)
	assert.Equal(t, 404, e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Code)
	assert.Equal(t, 400, e.call("DELETE", "/api/accounts/claude/default", "", nil).Code)
}

func TestInitFailureMeansNoRoutes(t *testing.T) {
	data := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(data, "accounts"), nil, 0o600)) // a file where the directory belongs
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: data, Token: "t"}})
	m := New(t.TempDir(), tmux.NewFakeExecutor(), nil)
	require.NoError(t, m.Init(c))
	assert.Equal(t, false, m.Status()["ready"])
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	_, pattern := mux.Handler(httptest.NewRequest("GET", "/api/accounts", nil))
	assert.Empty(t, pattern)
}

func TestCreate_SessionMadeThenFailedIsKilledBeforeTheDirectoryGoes(t *testing.T) {
	e := newEnv(t, nil)
	e.ses.failAfter = true
	rec := e.call("POST", "/api/accounts", `{"provider":"claude"}`, nil)
	assert.Equal(t, 500, rec.Code)
	list, _ := e.tx.ListSessions(context.Background())
	assert.Empty(t, list, "no login session is left behind")
	entries, _ := os.ReadDir(filepath.Join(e.data, "accounts", "claude"))
	assert.Empty(t, entries)
}

func TestDelete_UnreadableStoreIsNotNotFound(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.tx.KillSession("login-claude-" + id)
	dir := filepath.Join(e.data, "accounts", "claude")
	require.NoError(t, os.Chmod(dir, 0o000))
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	rec := e.call("DELETE", "/api/accounts/claude/"+id, "", nil)
	assert.Equal(t, 500, rec.Code)
	assert.JSONEq(t, `{"error":"list_failed"}`, rec.Body.String())
}

func TestCreate_UnreadableSessionListKeepsTheDirectory(t *testing.T) {
	e := newEnv(t, nil)
	e.ses.failAfter = true
	e.tx.SetReadHook(func(_ context.Context, op tmux.ReadOp, _ string) error {
		if op == tmux.ReadListSessions {
			return fmt.Errorf("tmux did not answer")
		}
		return nil
	})
	rec := e.call("POST", "/api/accounts", `{"provider":"claude"}`, nil)
	assert.Equal(t, 500, rec.Code)
	entries, _ := os.ReadDir(filepath.Join(e.data, "accounts", "claude"))
	assert.Len(t, entries, 1, "a session that may still be there keeps its directory")
}

// hideListTx lists no sessions, like a listing whose lines tmux printed in a form the parser skips.
type hideListTx struct{ *tmux.FakeExecutor }

func (hideListTx) ListSessions(context.Context) ([]tmux.TmuxSession, error) { return nil, nil }
func (hideListTx) KillSession(string) error                                 { return fmt.Errorf("kill failed") }

func TestCreate_SessionMissingFromTheListingKeepsTheDirectory(t *testing.T) {
	e := newEnv(t, nil)
	e.ses.failAfter = true
	e.m.tx = hideListTx{e.tx}
	rec := e.call("POST", "/api/accounts", `{"provider":"claude"}`, nil)
	assert.Equal(t, 500, rec.Code)
	entries, _ := os.ReadDir(filepath.Join(e.data, "accounts", "claude"))
	assert.Len(t, entries, 1, "has-session still sees it, so the directory stays")
}

// fakePlans answers like the quota module, and while it does it reads the accounts store (which takes the store's lock): a list
// that still held the lock when it asked would hang here.
type fakePlans struct {
	m     *Module
	plans map[string]string
	err   error
}

func (f *fakePlans) Plans() map[string]string {
	done := make(chan error, 1)
	go func() { _, err := f.m.store.List(); done <- err }()
	select {
	case f.err = <-done:
	case <-time.After(2 * time.Second):
		f.err = fmt.Errorf("the accounts store was locked while Plans ran")
	}
	return f.plans
}

func TestList_PlanComesFromTheQuotaReadingOutsideTheStoreLock(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.loginAs("claude", id, "uuid-1")
	key := quota.AccountKey("claude", "uuid-1/o")
	plans := &fakePlans{m: e.m, plans: map[string]string{key: "max_5x"}}
	e.m.core.Registry.Register(quota.PlansKey, plans)
	rec := e.call("GET", "/api/accounts", "", nil)
	require.Equal(t, 200, rec.Code)
	var out struct{ Accounts []struct{ ID, Plan string } }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.NoError(t, plans.err)
	got := map[string]string{}
	for _, a := range out.Accounts {
		got[a.ID] = a.Plan
	}
	assert.Equal(t, "max_5x", got[id])
	assert.Equal(t, "", got["default"])
}
