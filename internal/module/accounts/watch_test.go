package accounts

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/tmux"
)

// events is what has been broadcast so far.
func (e *env) waitLog(t *testing.T, s string) {
	t.Helper()
	require.Eventually(t, func() bool { return strings.Contains(e.logs.String(), s) }, 2*time.Second, 5*time.Millisecond, e.logs.String())
}

func TestWatch_IdentityWithoutCredentialIsNotDone(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	require.NoError(t, os.WriteFile(filepath.Join(e.data, "accounts", "claude", id, ".claude.json"),
		[]byte(`{"oauthAccount":{"accountUuid":"u1","organizationUuid":"o","emailAddress":"a@example.com"}}`), 0o600))
	time.Sleep(100 * time.Millisecond)
	assert.NotContains(t, e.logs.String(), "login done")
	e.loginAs("claude", id, "u1") // now the credential is there too
	e.waitLog(t, "login done claude/"+id)
}

func TestWatch_KeychainCredentialCounts(t *testing.T) {
	var asked []string
	e := newEnv(t, func(_ context.Context, service string) ([]byte, error) {
		asked = append(asked, service)
		return []byte(`{"claudeAiOauth":{"accessToken":"` + fakeToken + `","expiresAt":4102444800000}}`), nil
	})
	id, _ := create(t, e, "claude")
	os.WriteFile(filepath.Join(e.data, "accounts", "claude", id, ".claude.json"),
		[]byte(`{"oauthAccount":{"accountUuid":"u1","organizationUuid":"o"}}`), 0o600)
	e.waitLog(t, "login done claude/"+id)
}

// orderTx records whether the new directory was still there when the login session was ended.
type orderTx struct {
	tmux.Executor
	parent  string
	dirThen *atomic.Bool
}

func (o orderTx) KillSessionIfInstance(id, inst string) (bool, error) {
	entries, _ := os.ReadDir(o.parent)
	o.dirThen.Store(len(entries) > 0)
	return o.Executor.KillSessionIfInstance(id, inst)
}

func TestWatch_DuplicateEndsSessionThenRemovesDirectory(t *testing.T) {
	e := newEnv(t, nil)
	same := []byte(`{"oauthAccount":{"accountUuid":"same","organizationUuid":"o"}}`)
	require.NoError(t, os.WriteFile(filepath.Join(e.home, ".claude.json"), same, 0o600)) // the default login
	e.defaultCredential()
	var dirThen atomic.Bool
	e.m.tx = orderTx{Executor: e.tx, dirThen: &dirThen, parent: filepath.Join(e.data, "accounts", "claude")}
	id, _ := create(t, e, "claude")
	dir := filepath.Join(e.data, "accounts", "claude", id)
	e.loginAs("claude", id, "same")
	os.WriteFile(filepath.Join(dir, ".claude.json"), same, 0o600)
	e.waitLog(t, "was a duplicate")
	assert.True(t, dirThen.Load(), "the directory was removed before the session ended")
	assert.NoDirExists(t, dir)
	list, _ := e.tx.ListSessions(context.Background())
	assert.Empty(t, list)
	ev := strings.Join(e.events(), "\n")
	assert.Contains(t, ev, "duplicate_of")
	assert.Contains(t, ev, "claude/default")
}

func TestWatch_OtherInstanceIsNotKilled(t *testing.T) {
	e := newEnv(t, nil)
	os.WriteFile(filepath.Join(e.home, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"same","organizationUuid":"o"}}`), 0o600)
	e.defaultCredential()
	id, _ := create(t, e, "claude")
	e.tx.SetInstance("restarted") // tmux restarted: the id may now be someone else's session
	e.loginAs("claude", id, "same")
	os.WriteFile(filepath.Join(e.data, "accounts", "claude", id, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"same","organizationUuid":"o"}}`), 0o600)
	e.waitLog(t, "the duplicate stays")
	list, _ := e.tx.ListSessions(context.Background())
	assert.Len(t, list, 1)
	_, err := os.Stat(filepath.Join(e.data, "accounts", "claude", id))
	assert.NoError(t, err, "a session of that name is still there, so its directory stays")
}

func TestStopEndsWatchers(t *testing.T) {
	e := newEnv(t, nil)
	create(t, e, "claude")
	done := make(chan struct{})
	go func() { e.m.Stop(context.Background()); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop waited for a login that is not done")
	}
}

// Nothing of ~/.claude.json (the copied mcpServers) or of a credential reaches a response, an event or the log, on any path.
func TestNothingLeaks(t *testing.T) {
	e := newEnv(t, func(context.Context, string) ([]byte, error) { return []byte(fakeToken), nil })
	var seen []string
	note := func(rec interface{ String() string }) { seen = append(seen, rec.String()) }

	id, rec := create(t, e, "claude")
	note(rec.Body)
	e.loginAs("claude", id, "u1")
	e.waitLog(t, "login done")
	note(e.call("GET", "/api/accounts", "", nil).Body)
	note(e.call("PUT", "/api/accounts/selection", `{"provider":"claude","id":"`+id+`"}`, nil).Body)
	note(e.call("PUT", "/api/accounts/selection", `{"provider":"claude","id":"zzzzzzzz"}`, nil).Body)
	note(e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Body) // in use
	e.tx.KillSession("login-claude-" + id)
	note(e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Body)

	os.WriteFile(filepath.Join(e.home, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"same","organizationUuid":"o"},"mcpServers":{"x":"`+fakeHeader+`"}}`), 0o600)
	e.defaultCredential()
	id2, rec := create(t, e, "claude") // duplicate of default
	note(rec.Body)
	e.loginAs("claude", id2, "same")
	os.WriteFile(filepath.Join(e.data, "accounts", "claude", id2, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"same","organizationUuid":"o"}}`), 0o600)
	e.waitLog(t, "was a duplicate")

	e.ses.failNew = true
	note(e.call("POST", "/api/accounts", `{"provider":"codex"}`, nil).Body)
	quiet := strings.Join(e.events(), "\n") + e.logs.String() // only the list may name an email
	seen = append(seen, quiet)
	all := strings.Join(seen, "\n")
	assert.NotContains(t, all, fakeHeader)
	assert.NotContains(t, all, fakeToken)
	assert.NotContains(t, quiet, "example.com")
	assert.Contains(t, all, "login done") // the log was really captured
}

// Two new logins of one account finish together: both watchers keep the same one (the lower id), whichever looks first.
func TestWatch_OfTwoNewDuplicatesTheLowerIDStays(t *testing.T) {
	e := newEnv(t, nil)
	e.m.every = time.Hour // the watchers stay out of it; loginDone is called by hand
	a, _ := create(t, e, "claude")
	b, _ := create(t, e, "claude")
	if b < a {
		a, b = b, a
	}
	e.loginAs("claude", a, "u1")
	e.loginAs("claude", b, "u1")
	e.tx.KillSession("login-claude-" + a) // both login sessions ended by themselves
	e.tx.KillSession("login-claude-" + b)
	accA, _, _ := e.m.find("claude", a)
	e.m.loginDone(context.Background(), accA, "login-claude-"+a, "", "")
	assert.DirExists(t, filepath.Join(e.data, "accounts", "claude", a), "the lower id is the keeper")
	accB, _, _ := e.m.find("claude", b)
	e.m.loginDone(context.Background(), accB, "login-claude-"+b, "", "")
	assert.NoDirExists(t, filepath.Join(e.data, "accounts", "claude", b))
}

// defaultCredential gives the default directory a readable login, as Claude Code keeps it without a keychain.
func (e *env) defaultCredential() {
	os.MkdirAll(filepath.Join(e.home, ".claude"), 0o700)
	os.WriteFile(filepath.Join(e.home, ".claude", ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"`+fakeToken+`","expiresAt":4102444800000}}`), 0o600)
}

// A default with the same identity but no readable credential is no keeper: the new, whole login stays.
func TestWatch_AKeeperNeedsAWholeLogin(t *testing.T) {
	e := newEnv(t, nil)
	os.WriteFile(filepath.Join(e.home, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"u1","organizationUuid":"o"}}`), 0o600)
	id, _ := create(t, e, "claude")
	e.loginAs("claude", id, "u1")
	e.waitLog(t, "login done")
	assert.DirExists(t, filepath.Join(e.data, "accounts", "claude", id))
}

// A finished login is announced, and an expired credential is still a finished one: it is there.
func TestWatch_ExpiredLoginIsDoneAndAnnounced(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.loginAs("claude", id, "u1")
	os.WriteFile(filepath.Join(e.data, "accounts", "claude", id, ".credentials.json"),
		[]byte(`{"claudeAiOauth":{"accessToken":"`+fakeToken+`","expiresAt":1000}}`), 0o600)
	e.waitLog(t, "login done")
	assert.GreaterOrEqual(t, strings.Count(strings.Join(e.events(), "\n"), `"accounts.changed"`), 2, "the create and the finished login")
}
