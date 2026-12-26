package accounts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	uuidA = "00000000-0000-4000-8000-00000000000a"
	uuidO = "00000000-0000-4000-8000-0000000000b0"
)

func write(t *testing.T, path, body string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte(body), 0o600))
}

func newStore(t *testing.T) (*Store, string) {
	t.Helper()
	home := t.TempDir()
	return New(filepath.Join(t.TempDir(), "data"), home, "host-1"), home
}

// login makes the account directory look logged in, as the CLI would.
func login(t *testing.T, s *Store, a Account, provider string) {
	t.Helper()
	if provider == "claude" {
		write(t, filepath.Join(a.Dir, ".claude.json"), `{"oauthAccount":{"accountUuid":"`+uuidA+`","organizationUuid":"`+uuidO+`","emailAddress":"a@example.com"}}`)
		return
	}
	write(t, filepath.Join(a.Dir, "auth.json"), `{"tokens":{"access_token":"FAKE-TOKEN-do-not-leak","account_id":"acct-1"}}`)
}

func TestCreate_ClaudeLinksOnlyWhatExists(t *testing.T) {
	s, home := newStore(t)
	write(t, filepath.Join(home, ".claude", "settings.json"), `{}`)
	write(t, filepath.Join(home, ".claude", "projects", "p", "a.jsonl"), `x`)
	write(t, filepath.Join(home, ".claude", ".credentials.json"), `FAKE-TOKEN-do-not-leak`)
	write(t, filepath.Join(home, ".claude.json"), `{"theme":"dark","mcpServers":{"m":{}},"projects":{"/w":{"hasTrustDialogAccepted":true,"allowedTools":["x"]}},"oauthAccount":{"emailAddress":"x@example.com"},"userID":"u"}`)
	a, err := s.Create("claude")
	require.NoError(t, err)
	assert.Regexp(t, `^[0-9a-f]{8}$`, a.ID)
	assert.Equal(t, filepath.Join(s.root, "claude", a.ID), a.Dir)
	st, _ := os.Stat(a.Dir)
	assert.Equal(t, os.FileMode(0o700), st.Mode().Perm())
	l, err := os.Readlink(filepath.Join(a.Dir, "settings.json"))
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(home, ".claude", "settings.json"), l)
	_, err = os.Lstat(filepath.Join(a.Dir, "projects"))
	assert.NoError(t, err)
	for _, n := range []string{"CLAUDE.md", "skills", ".credentials.json"} {
		_, err = os.Lstat(filepath.Join(a.Dir, n))
		assert.True(t, os.IsNotExist(err), n)
	}
	b, err := os.ReadFile(filepath.Join(a.Dir, ".claude.json"))
	require.NoError(t, err)
	var got map[string]any
	require.NoError(t, json.Unmarshal(b, &got))
	assert.Equal(t, map[string]any{
		"hasCompletedOnboarding": true, "theme": "dark", "mcpServers": map[string]any{"m": map[string]any{}},
		"projects": map[string]any{"/w": map[string]any{"hasTrustDialogAccepted": true}},
	}, got)
	assert.NotContains(t, string(b), "oauthAccount")
}

func TestCreate_NoSourceFileOrBrokenOne(t *testing.T) {
	for _, body := range []string{"", "not json"} {
		s, home := newStore(t)
		if body != "" {
			write(t, filepath.Join(home, ".claude.json"), body)
		}
		a, err := s.Create("claude")
		require.NoError(t, err)
		b, _ := os.ReadFile(filepath.Join(a.Dir, ".claude.json"))
		assert.JSONEq(t, `{"hasCompletedOnboarding":true}`, string(b))
	}
}

func TestCreate_Codex(t *testing.T) {
	s, home := newStore(t)
	write(t, filepath.Join(home, ".codex", "config.toml"), ``)
	write(t, filepath.Join(home, ".codex", "auth.json"), `FAKE-TOKEN-do-not-leak`)
	a, err := s.Create("codex")
	require.NoError(t, err)
	_, err = os.Lstat(filepath.Join(a.Dir, "config.toml"))
	assert.NoError(t, err)
	_, err = os.Lstat(filepath.Join(a.Dir, "auth.json"))
	assert.True(t, os.IsNotExist(err))
}

func TestCreate_UnknownProvider(t *testing.T) {
	s, _ := newStore(t)
	for _, p := range []string{"gemini", "", "../x", "Claude"} {
		_, err := s.Create(p)
		assert.ErrorIs(t, err, ErrUnknownProvider, p)
	}
}

func TestRemove_DoesNotFollowLinksAndRejectsBadIds(t *testing.T) {
	s, home := newStore(t)
	write(t, filepath.Join(home, ".claude", "projects", "p", "a.jsonl"), `keep`)
	write(t, filepath.Join(home, ".claude", "settings.json"), `keep`)
	a, err := s.Create("claude")
	require.NoError(t, err)
	require.NoError(t, s.Remove("claude", a.ID))
	_, err = os.Stat(a.Dir)
	assert.True(t, os.IsNotExist(err))
	b, err := os.ReadFile(filepath.Join(home, ".claude", "projects", "p", "a.jsonl"))
	require.NoError(t, err)
	assert.Equal(t, "keep", string(b))
	_, err = os.Stat(filepath.Join(home, ".claude", "settings.json"))
	assert.NoError(t, err)

	assert.ErrorIs(t, s.Remove("claude", a.ID), ErrNotFound)
	assert.ErrorIs(t, s.Remove("claude", "default"), ErrReservedID)
	for _, id := range []string{"../../x", "ABCDEF12", "1234567", ""} {
		assert.ErrorIs(t, s.Remove("claude", id), ErrNotFound, id)
	}
	assert.ErrorIs(t, s.Remove("gemini", a.ID), ErrUnknownProvider)
}

func TestSelect_NeedsLoginAndFallsBack(t *testing.T) {
	s, _ := newStore(t)
	a, err := s.Create("claude")
	require.NoError(t, err)
	assert.ErrorIs(t, s.Select("claude", a.ID), ErrNotLoggedIn)
	assert.ErrorIs(t, s.Select("claude", "deadbeef"), ErrNotFound)
	assert.ErrorIs(t, s.Select("gemini", "default"), ErrUnknownProvider)
	assert.Empty(t, s.Env())

	login(t, s, a, "claude")
	require.NoError(t, s.Select("claude", a.ID))
	assert.Equal(t, []string{"CLAUDE_CONFIG_DIR=" + a.Dir, "ANTHROPIC_API_KEY=", "ANTHROPIC_AUTH_TOKEN=", "CLAUDE_CODE_OAUTH_TOKEN="}, s.Env())
	st, _ := os.Stat(filepath.Join(s.root, "selection.json"))
	assert.Equal(t, os.FileMode(0o600), st.Mode().Perm())
	// a fresh store reads the saved selection
	assert.Equal(t, s.Env(), New(filepath.Dir(s.root), s.home, "host-1").Env())

	accs, err := s.List()
	require.NoError(t, err)
	require.Len(t, accs, 3) // claude default + new, codex default
	assert.Equal(t, "default", accs[0].ID)
	assert.False(t, accs[0].Selected)
	assert.Equal(t, a.ID, accs[1].ID)
	assert.True(t, accs[1].Selected)
	assert.True(t, accs[1].LoggedIn)
	assert.Equal(t, "a@example.com", accs[1].Email)

	require.NoError(t, os.Remove(filepath.Join(a.Dir, ".claude.json"))) // logged out later: back to default, file untouched
	assert.Empty(t, s.Env())
	accs, _ = s.List()
	assert.True(t, accs[0].Selected)
	assert.False(t, accs[1].Selected)

	require.NoError(t, s.Select("claude", "default"))
	assert.Empty(t, s.Env())
}

func TestEnv_CodexAndBoth(t *testing.T) {
	s, _ := newStore(t)
	c, _ := s.Create("codex")
	l, _ := s.Create("claude")
	login(t, s, c, "codex")
	login(t, s, l, "claude")
	require.NoError(t, s.Select("codex", c.ID))
	assert.Equal(t, []string{"CODEX_HOME=" + c.Dir}, s.Env())
	require.NoError(t, s.Select("claude", l.ID))
	assert.Len(t, s.Env(), 5)
	assert.Equal(t, []string{"CODEX_HOME=" + c.Dir}, s.EnvFor("codex", c.ID))
	assert.Equal(t, []string{"CLAUDE_CONFIG_DIR=" + l.Dir, "ANTHROPIC_API_KEY=", "ANTHROPIC_AUTH_TOKEN=", "CLAUDE_CODE_OAUTH_TOKEN="}, s.EnvFor("claude", l.ID))
	assert.Nil(t, s.EnvFor("claude", "../x"))
	assert.Nil(t, s.EnvFor("claude", "default"), "the default directory gets no variables")
}

func TestRemove_SelectedFallsBackToDefault(t *testing.T) {
	s, _ := newStore(t)
	a, _ := s.Create("codex")
	login(t, s, a, "codex")
	require.NoError(t, s.Select("codex", a.ID))
	require.NoError(t, s.Remove("codex", a.ID))
	assert.Empty(t, s.Env())
	b, _ := os.ReadFile(filepath.Join(s.root, "selection.json"))
	assert.NotContains(t, string(b), a.ID)
}

func TestDirs(t *testing.T) {
	s, _ := newStore(t)
	assert.Empty(t, s.Dirs("claude"))
	a, _ := s.Create("claude")
	require.NoError(t, os.Mkdir(filepath.Join(s.root, "claude", "not-an-id"), 0o700))
	assert.Equal(t, []string{a.Dir}, s.Dirs("claude"), "only account directories")
	assert.Empty(t, s.Dirs("codex"))
}

func TestCreate_RefusesALinkedProviderDirectory(t *testing.T) {
	s, _ := newStore(t)
	outside := t.TempDir()
	require.NoError(t, os.MkdirAll(s.root, 0o700))
	require.NoError(t, os.Symlink(outside, filepath.Join(s.root, "claude")))
	_, err := s.Create("claude")
	assert.ErrorIs(t, err, ErrNotDirectory)
	entries, _ := os.ReadDir(outside)
	assert.Empty(t, entries, "nothing is written through the link")
}

func TestRemove_SelectionFirst_AFailedSaveKeepsTheAccount(t *testing.T) {
	s, _ := newStore(t)
	a, err := s.Create("claude")
	require.NoError(t, err)
	login(t, s, a, "claude")
	require.NoError(t, s.Select("claude", a.ID))
	require.NoError(t, os.Chmod(s.root, 0o500)) // the selection cannot be rewritten
	t.Cleanup(func() { os.Chmod(s.root, 0o700) })
	require.Error(t, s.Remove("claude", a.ID))
	_, err = os.Stat(a.Dir)
	assert.NoError(t, err, "the account is still there when Remove says it failed")
}

// The conversations of every account land under the default projects (the agent module reads transcripts only there), even when
// the default directory had none yet.
func TestCreate_ClaudeProjectsAlwaysLinked(t *testing.T) {
	s, home := newStore(t)
	a, err := s.Create("claude")
	require.NoError(t, err)
	l, err := os.Readlink(filepath.Join(a.Dir, "projects"))
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(home, ".claude", "projects"), l)
	assert.DirExists(t, l)
}

func TestAccountOfTranscript(t *testing.T) {
	s, home := newStore(t)
	acc := filepath.Join(s.root, "claude", "0a1b2c3d")
	cx := filepath.Join(s.root, "codex", "0a1b2c3d")
	cases := []struct {
		name, provider, path, want string
		ok                         bool
	}{
		{"claude account", "claude", acc + "/projects/p/s.jsonl", "0a1b2c3d", true},
		{"claude default", "claude", home + "/.claude/projects/p/s.jsonl", "default", true},
		{"codex account", "codex", cx + "/sessions/2026/09/18/r.jsonl", "0a1b2c3d", true},
		{"codex default", "codex", home + "/.codex/sessions/2026/r.jsonl", "default", true},
		{"outside dir is not recorded", "claude", "/elsewhere/.claude/projects/p/s.jsonl", "", false},
		{"no projects segment", "claude", acc + "/other/s.jsonl", "", false},
		{"two projects segments: the last one splits", "claude", acc + "/projects/-w/projects/s.jsonl", "", false},
		{"an account of the other provider", "codex", acc + "/sessions/s.jsonl", "", false},
		{"unknown provider", "grok", acc + "/projects/s.jsonl", "", false},
		{"a path already resolved to the default dir is default (known limit)", "claude", home + "/.claude/projects/p/s.jsonl", "default", true},
	}
	for _, c := range cases {
		id, ok := s.AccountOfTranscript(c.provider, c.path)
		assert.Equal(t, c.ok, ok, c.name)
		assert.Equal(t, c.want, id, c.name)
	}
}

func TestEnvWith_ReplacesOneProvidersSelection(t *testing.T) {
	s, _ := newStore(t)
	a, err := s.Create("claude")
	require.NoError(t, err)
	login(t, s, a, "claude")
	c, err := s.Create("codex")
	require.NoError(t, err)
	login(t, s, c, "codex")
	require.NoError(t, s.Select("codex", c.ID))
	cenv := []string{"CODEX_HOME=" + c.Dir}
	assert.Equal(t, cenv, s.EnvWith("claude", "default"))
	assert.Equal(t, append(envOf("claude", a.Dir), cenv...), s.EnvWith("claude", a.ID))
	require.NoError(t, s.Select("claude", a.ID))
	assert.Equal(t, cenv, s.EnvWith("claude", "default"), "the selected claude account is replaced by default")
	assert.Equal(t, envOf("claude", a.Dir), s.EnvWith("codex", "default"))
}

func TestAccountOfTranscript_TheLastProjectsSegmentSplits(t *testing.T) {
	home := filepath.Join(t.TempDir(), "projects", "me")
	s := New(filepath.Join(home, "data"), home, "h")
	id, ok := s.AccountOfTranscript("claude", home+"/.claude/projects/-w/s.jsonl")
	assert.True(t, ok)
	assert.Equal(t, "default", id)
}
