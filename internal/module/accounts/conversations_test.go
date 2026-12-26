package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/tmux"
)

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	require.Eventually(t, ok, 3*time.Second, 5*time.Millisecond)
}

// newEnvWrapped makes the module with its disk write wrapped from the start, so the writer never sees the seam change.
func newEnvWrapped(t *testing.T, wrap func(real func([]convRow) error) func([]convRow) error) *env {
	t.Helper()
	convWriteSeam = wrap
	defer func() { convWriteSeam = nil }()
	return newEnv(t, nil)
}

func (e *env) transcript(provider, id string) string {
	if provider == "claude" {
		if id == "default" {
			return filepath.Join(e.home, ".claude", "projects", "-w", "s.jsonl")
		}
		return filepath.Join(e.data, "accounts", "claude", id, "projects", "-w", "s.jsonl")
	}
	return filepath.Join(e.data, "accounts", "codex", id, "sessions", "2026", "r.jsonl")
}

func (e *env) whose(sid string) (map[string]string, int) {
	rec := e.call("GET", "/api/accounts/conversation/"+sid, "", nil)
	var out map[string]string
	json.Unmarshal(rec.Body.Bytes(), &out)
	return out, rec.Code
}

func TestNoteTranscript_RecordsTheAccountPerConversation(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", id))
	e.m.NoteTranscript("cc", "s2", e.transcript("claude", "default"))
	e.m.NoteTranscript("codex", "s3", e.transcript("codex", "0a1b2c3d"))
	e.m.NoteTranscript("cc", "s4", "/elsewhere/.claude/projects/p/s.jsonl")
	e.m.NoteTranscript("opencode", "s5", e.transcript("claude", id))
	e.m.NoteTranscript("cc", "", e.transcript("claude", id))
	waitFor(t, func() bool { e.m.conv.mu.Lock(); defer e.m.conv.mu.Unlock(); return len(e.m.conv.pending) == 0 })
	got, code := e.whose("s1")
	assert.Equal(t, 200, code)
	assert.Equal(t, map[string]string{"provider": "claude", "id": id}, got)
	got, _ = e.whose("s2")
	assert.Equal(t, map[string]string{"provider": "claude", "id": "default"}, got)
	for _, sid := range []string{"s3", "s4", "s5", "", "nope"} { // s3: its codex account directory does not exist
		_, code = e.whose(sid + "x")
		assert.Equal(t, 404, code, sid)
	}
}

func TestNoteTranscript_SameAccountIsNotWrittenTwice(t *testing.T) {
	var n atomic.Int32
	e := newEnvWrapped(t, func(real func([]convRow) error) func([]convRow) error {
		return func(b []convRow) error { n.Add(1); return real(b) }
	})
	for i := 0; i < 5; i++ {
		e.m.NoteTranscript("cc", "s1", e.transcript("claude", "default"))
		time.Sleep(10 * time.Millisecond)
	}
	waitFor(t, func() bool { return n.Load() >= 1 })
	time.Sleep(50 * time.Millisecond)
	assert.EqualValues(t, 1, n.Load())
	id, _ := create(t, e, "claude")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", id))
	waitFor(t, func() bool { return n.Load() == 2 })
	got, _ := e.whose("s1")
	assert.Equal(t, id, got["id"], "the last account wins")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", "default"))
	waitFor(t, func() bool { return n.Load() == 3 })
}

func TestConversations_TrimsTheOldestAndSurvivesAReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	c, err := openConversations(path)
	require.NoError(t, err)
	c.limit = 3
	c.start()
	for _, s := range []string{"a", "b", "c", "d", "e"} {
		c.note(convRow{s, "claude", "default"})
		waitFor(t, func() bool { c.mu.Lock(); defer c.mu.Unlock(); return len(c.pending) == 0 })
	}
	c.close()
	c, err = openConversations(path)
	require.NoError(t, err)
	defer c.close()
	for s, want := range map[string]bool{"a": false, "b": false, "c": true, "d": true, "e": true} {
		_, _, ok := c.lookup(s)
		assert.Equal(t, want, ok, s)
	}
}

func TestNoteTranscript_DoesNotWaitForTheWriter(t *testing.T) {
	block, fail := make(chan struct{}), atomic.Bool{}
	var wrote atomic.Int32
	e := newEnvWrapped(t, func(real func([]convRow) error) func([]convRow) error {
		return func(b []convRow) error {
			<-block
			if fail.Load() {
				return errors.New("disk full")
			}
			wrote.Add(1)
			return real(b)
		}
	})
	start := time.Now()
	for i := 0; i < 50; i++ {
		e.m.NoteTranscript("cc", "s"+string(rune('a'+i%26)), e.transcript("claude", "default"))
	}
	assert.Less(t, time.Since(start), 200*time.Millisecond, "the writer is stuck, the hook is not")
	fail.Store(true)
	close(block)
	waitFor(t, func() bool { e.m.conv.mu.Lock(); defer e.m.conv.mu.Unlock(); return len(e.m.conv.pending) > 0 })
	assert.Zero(t, wrote.Load())
	got, code := e.whose("sa") // still answered from the queue
	assert.Equal(t, 200, code, got)
	fail.Store(false)
	e.m.NoteTranscript("cc", "sa", e.transcript("claude", "default")) // the next kick writes the whole batch
	waitFor(t, func() bool { e.m.conv.mu.Lock(); defer e.m.conv.mu.Unlock(); return len(e.m.conv.pending) == 0 })
	assert.EqualValues(t, 1, wrote.Load())
}

func TestStop_WritesWhatIsQueued(t *testing.T) {
	block := make(chan struct{})
	e := newEnvWrapped(t, func(real func([]convRow) error) func([]convRow) error {
		return func(b []convRow) error { <-block; return real(b) }
	})
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", "default"))
	go func() { time.Sleep(50 * time.Millisecond); close(block) }()
	require.NoError(t, e.m.Stop(context.Background()))
	c2, err := openConversations(filepath.Join(e.data, "accounts", "conversations.db"))
	require.NoError(t, err)
	defer c2.close()
	_, _, ok := c2.lookup("s1")
	assert.True(t, ok)
}

func TestConversationRoute_AdminOnlyAndDeletedAccountIs404(t *testing.T) {
	e := newEnv(t, nil)
	id, _ := create(t, e, "claude")
	e.tx.KillSession("login-claude-" + id)
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", id))
	dev := e.call("GET", "/api/accounts/conversation/s1", "", func(c context.Context) context.Context {
		return devices.WithPrincipal(devices.WithAdmin(c), devices.Principal{ID: "d_aaaaaaaaaaaa"})
	})
	assert.Equal(t, 403, dev.Code)
	assert.Equal(t, 403, e.call("GET", "/api/accounts/conversation/s1", "", func(c context.Context) context.Context { return c }).Code)
	rec := e.call("GET", "/api/accounts/conversation/s1", "", nil)
	assert.JSONEq(t, `{"provider":"claude","id":"`+id+`"}`, rec.Body.String())
	require.Equal(t, 204, e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Code)
	_, code := e.whose("s1")
	assert.Equal(t, 404, code, "the record stays, the answer says the account is gone")
}

func TestChooser(t *testing.T) {
	e := newEnv(t, nil)
	a, _ := create(t, e, "claude")
	b, _ := create(t, e, "claude")
	e.loginAs("claude", a, "ua")
	e.loginAs("claude", b, "ub")
	var ch accounts.EnvChooser = e.m
	dir := func(id string) string { return filepath.Join(e.data, "accounts", "claude", id) }
	has := func(env []string, id string) bool {
		return strings.Contains(strings.Join(env, "\n"), "CLAUDE_CONFIG_DIR="+dir(id))
	}

	require.Equal(t, 204, e.call("PUT", "/api/accounts/selection", `{"provider":"claude","id":"`+a+`"}`, nil).Code)
	env, err := ch.EnvForAccount("claude", b)
	require.NoError(t, err)
	assert.True(t, has(env, b) && !has(env, a))
	defaultLogin := func(on bool) {
		body := `{}`
		if on {
			body = `{"oauthAccount":{"accountUuid":"ud","organizationUuid":"o","emailAddress":"ud@example.com"}}`
		}
		require.NoError(t, os.WriteFile(filepath.Join(e.home, ".claude.json"), []byte(body), 0o600))
	}
	_, err = ch.EnvForAccount("claude", "default")
	assert.ErrorIs(t, err, accounts.ErrUnavailable, "a logged-out default is no account to start on")
	defaultLogin(true)
	env, err = ch.EnvForAccount("claude", "default")
	require.NoError(t, err)
	assert.Empty(t, env, "default is chosen over the selected a")
	for _, c := range [][2]string{{"claude", "00000000"}, {"grok", "default"}, {"codex", "0a1b2c3d"}} {
		_, err = ch.EnvForAccount(c[0], c[1])
		assert.ErrorIs(t, err, accounts.ErrUnavailable, c)
	}
	unlogged, _ := create(t, e, "claude")
	_, err = ch.EnvForAccount("claude", unlogged)
	assert.ErrorIs(t, err, accounts.ErrUnavailable)

	assert.True(t, has(ch.EnvForConversation("none"), a), "no record: the selected account")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", b))
	assert.True(t, has(ch.EnvForConversation("s1"), b))
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", "default")) // b, then default: the last one
	assert.Empty(t, ch.EnvForConversation("s1"))
	e.m.NoteTranscript("cc", "s2", e.transcript("claude", "default"))
	defaultLogin(false)
	assert.True(t, has(ch.EnvForConversation("s2"), a), "its default logged out: the selected one")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", b))
	e.tx.KillSession("login-claude-" + b)
	require.Equal(t, 204, e.call("DELETE", "/api/accounts/claude/"+b, "", nil).Code)
	assert.True(t, has(ch.EnvForConversation("s1"), a), "a deleted account: the selected one")
}

func TestConversationsLeakNothing(t *testing.T) {
	var failing atomic.Bool
	var data string
	e := newEnvWrapped(t, func(real func([]convRow) error) func([]convRow) error {
		return func(b []convRow) error {
			if failing.Load() {
				return errors.New(data + " u1@example.com " + fakeToken)
			}
			return real(b)
		}
	})
	data = e.data
	id, _ := create(t, e, "claude")
	e.loginAs("claude", id, "u1")
	e.m.NoteTranscript("cc", "s1", e.transcript("claude", id))
	waitFor(t, func() bool { e.m.conv.mu.Lock(); defer e.m.conv.mu.Unlock(); return len(e.m.conv.pending) == 0 })
	failing.Store(true)
	e.m.NoteTranscript("cc", "s2", e.transcript("claude", id))
	waitFor(t, func() bool { return strings.Contains(e.logs.String(), "not written") })
	body := e.call("GET", "/api/accounts/conversation/s1", "", nil).Body.String()
	assert.NotContains(t, body+e.logs.String(), e.data)
	assert.NotContains(t, body+e.logs.String(), "example.com")
	assert.NotContains(t, body+e.logs.String(), fakeToken)
}

// A record the disk dropped for being among the oldest is written again the next time it is noted: what is cached as written
// never outlives the disk (and the cache is bounded by the same limit).
func TestConversations_APrunedRecordIsWrittenAgain(t *testing.T) {
	c, err := openConversations(filepath.Join(t.TempDir(), "c.db"))
	require.NoError(t, err)
	c.limit, c.every = 2, time.Hour
	c.start()
	t.Cleanup(c.close)
	settled := func() bool { c.mu.Lock(); defer c.mu.Unlock(); return len(c.pending) == 0 }
	for _, s := range []string{"s1", "s2", "s3"} {
		c.note(convRow{s, "claude", "default"})
		waitFor(t, settled)
		time.Sleep(2 * time.Millisecond) // a later write has a later time
	}
	_, _, ok := c.lookup("s1")
	require.False(t, ok, "s1 is the oldest of three with room for two")
	c.note(convRow{"s1", "claude", "default"})
	waitFor(t, settled)
	_, _, ok = c.lookup("s1")
	assert.True(t, ok)
}

// A note after close has begun is dropped instead of sitting in a queue nobody will write.
func TestConversations_NothingIsQueuedAfterClose(t *testing.T) {
	c, err := openConversations(filepath.Join(t.TempDir(), "c.db"))
	require.NoError(t, err)
	c.start()
	c.note(convRow{"s1", "claude", "default"})
	c.close()
	c.note(convRow{"s2", "claude", "default"})
	c.mu.Lock()
	defer c.mu.Unlock()
	assert.Empty(t, c.pending)
}

// Without its conversation records the module offers neither a named start nor a conversation's own, and says so in its status
// (which accounts.session.v1 reads): a conversation would otherwise start silently on the selected account.
func TestInit_NoConversationRecordsOffersNoChooser(t *testing.T) {
	data := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(data, "accounts", "conversations.db"), 0o700)) // a directory cannot be opened as one
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: data, Token: "t", HostID: "h"}})
	tx := tmux.NewFakeExecutor()
	c.Registry.Register(session.RegistryKey, &fakeSessions{tx: tx})
	m := New(t.TempDir(), tx, nil)
	require.NoError(t, m.Init(c))
	t.Cleanup(func() { m.Stop(context.Background()) })
	assert.Equal(t, map[string]any{"ready": true, "conversations": false}, m.Status())
	_, ok := c.Registry.Get(accounts.ChooserKey)
	assert.False(t, ok)
}
