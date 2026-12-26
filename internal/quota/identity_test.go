package quota

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	uuidA = "00000000-0000-4000-8000-00000000000a"
	uuidO = "00000000-0000-4000-8000-0000000000b0"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte(body), 0o600))
}

func claudeJSON(extra string) string {
	return `{"secretField":"do-not-leak","oauthAccount":{"accountUuid":"` + uuidA + `","organizationUuid":"` + uuidO + `","emailAddress":"user@example.com"` + extra + `}}`
}

func TestParseStatusline(t *testing.T) {
	raw := json.RawMessage(`{"session_id":"s1","transcript_path":"/h/.claude/projects/-x/a.jsonl",
		"rate_limits":{"five_hour":{"used_percentage":12.5,"resets_at":1700000000},"seven_day":{"used_percentage":"bad","resets_at":1700600000}}}`)
	got, ok := ParseStatusline(raw, 42)
	require.True(t, ok)
	assert.Equal(t, "s1", got.SessionID)
	assert.Equal(t, "/h/.claude", got.ConfigDir)
	assert.Equal(t, []Window{{Kind: "5h", Minutes: 300, PercentUsed: 12.5, ResetsAt: 1700000000000, At: 42}}, got.Windows, "a malformed window drops only itself")

	_, ok = ParseStatusline(json.RawMessage(`{"transcript_path":"/h/.claude/projects/x","rate_limits":{}}`), 1)
	assert.False(t, ok, "no window")
	_, ok = ParseStatusline(json.RawMessage(`{"transcript_path":"/h/.claude/notes/x","rate_limits":{"five_hour":{"used_percentage":1,"resets_at":2}}}`), 1)
	assert.False(t, ok, "no /projects/ in the path")
	got, ok = ParseStatusline(json.RawMessage(`{"transcript_path":"/h/projects/.claude/projects/x","rate_limits":{"five_hour":{"used_percentage":1,"resets_at":2}}}`), 1)
	require.True(t, ok)
	assert.Equal(t, "/h/projects/.claude", got.ConfigDir, "the last /projects/ counts")
	_, ok = ParseStatusline(json.RawMessage(`not json`), 1)
	assert.False(t, ok)
}

func TestClaudeIdentity_DefaultDirReadsHomeFile(t *testing.T) {
	home := t.TempDir()
	writeFile(t, filepath.Join(home, ".claude.json"), claudeJSON(""))
	id, err := ClaudeIdentity(home, filepath.Join(home, ".claude"), "host-1")
	require.NoError(t, err)
	assert.Equal(t, AccountKey("claude", uuidA+"/"+uuidO), id.AccountID)
	assert.Equal(t, "user@example.com", id.Label)
	assert.NotContains(t, id.AccountID, uuidA)
}

func TestClaudeIdentity_OtherDirReadsItsOwnFile(t *testing.T) {
	home, dir := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	writeFile(t, filepath.Join(dir, ".claude.json"), claudeJSON(""))
	id, err := ClaudeIdentity(home, dir, "host-1")
	require.NoError(t, err)
	assert.Equal(t, AccountKey("claude", uuidA+"/"+uuidO), id.AccountID)
}

func TestClaudeIdentity_SameAccountSameIDOnTwoHosts(t *testing.T) {
	h1, h2 := t.TempDir(), t.TempDir()
	writeFile(t, filepath.Join(h1, ".claude.json"), claudeJSON(""))
	writeFile(t, filepath.Join(h2, ".claude.json"), claudeJSON(""))
	a, err1 := ClaudeIdentity(h1, filepath.Join(h1, ".claude"), "host-1")
	b, err2 := ClaudeIdentity(h2, filepath.Join(h2, ".claude"), "host-2")
	require.NoError(t, err1)
	require.NoError(t, err2)
	assert.Equal(t, a.AccountID, b.AccountID)
}

func TestClaudeIdentity_Failures(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	_, err := ClaudeIdentity(home, dir, "h")
	assert.ErrorIs(t, err, ErrNoLogin, "no file")

	writeFile(t, filepath.Join(home, ".claude.json"), `{"secretField":"do-not-leak", broken`)
	_, err = ClaudeIdentity(home, dir, "h")
	require.Error(t, err, "broken JSON")
	assert.NotContains(t, err.Error(), "do-not-leak")
	assert.NotContains(t, err.Error(), "secretField")
}

func TestClaudeIdentity_HostScopedWhenNoAccount(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	for name, body := range map[string]string{
		"no oauthAccount": `{"secretField":"do-not-leak"}`,
		"no accountUuid":  `{"oauthAccount":{"organizationUuid":"` + uuidO + `","emailAddress":"user@example.com"}}`,
	} {
		writeFile(t, filepath.Join(home, ".claude.json"), body)
		id, err := ClaudeIdentity(home, dir, "host-1")
		require.NoError(t, err, name)
		assert.Equal(t, AccountKey("claude", "host:host-1:"+dir), id.AccountID, name)
		other, _ := ClaudeIdentity(home, dir, "host-2")
		assert.NotEqual(t, id.AccountID, other.AccountID, name+": not merged across hosts")
		assert.False(t, strings.Contains(id.Label+id.AccountID, "do-not-leak"), name)
	}
}

func TestIsHostScoped(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(t.TempDir(), "acct")
	writeFile(t, filepath.Join(dir, ".claude.json"), `{"hasCompletedOnboarding":true}`)
	id, err := ClaudeIdentity(home, dir, "h")
	require.NoError(t, err)
	assert.True(t, IsHostScoped(id), "no oauthAccount: the host-scoped fallback")
	writeFile(t, filepath.Join(dir, ".claude.json"), claudeJSON(""))
	id, err = ClaudeIdentity(home, dir, "h")
	require.NoError(t, err)
	assert.False(t, IsHostScoped(id))
	assert.False(t, IsHostScoped(Identity{AccountID: "x"}))
}
