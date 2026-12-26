package quota

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const claudeSample = `{"five_hour":{"utilization":37.5,"resets_at":"2026-12-21T18:00:00Z"},"seven_day":{"utilization":12,"resets_at":1766900000},
"limits":[{"kind":"weekly_scoped","percent":20,"resets_at":"2026-12-28T00:00:00Z","scope":{"model":{"display_name":"Fable"}}}],
"spend":{"enabled":true,"used":{"amount_minor":1500,"currency":"USD","exponent":2},"limit":{"amount_minor":20000,"currency":"USD","exponent":2}}}`

func credDoc(token string, expires time.Time, tier string) string {
	return fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"expiresAt":%d,"subscriptionType":"max","rateLimitTier":%q},"mcpOAuth":{}}`, token, expires.UnixMilli(), tier)
}

// claudeEnv is a logged-in home with the credential file written; the keychain is nobody's unless run is given.
func claudeEnv(t *testing.T, run func(context.Context, string) ([]byte, error)) (*Claude, string) {
	t.Helper()
	home := t.TempDir()
	writeFile(t, filepath.Join(home, ".claude.json"), claudeJSON(""))
	writeFile(t, filepath.Join(home, ".claude", ".credentials.json"), credDoc("sentinel-token", time.Now().Add(time.Hour), "default_claude_max_20x"))
	return NewClaude(home, filepath.Join(home, ".claude"), "host-1", run), home
}

func TestClaudeAccountIsTheStatuslineAccount(t *testing.T) {
	c, home := claudeEnv(t, nil)
	got, err := c.Account()
	require.NoError(t, err)
	want, err := ClaudeIdentity(home, filepath.Join(home, ".claude"), "host-1")
	require.NoError(t, err)
	assert.Equal(t, want, got)
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	assert.Equal(t, want.AccountID, cred.AccountID)
	assert.Equal(t, "max_20x", cred.Plan)
	assert.Equal(t, "sentinel-token", cred.Token)
}

func TestClaudeCredentialStates(t *testing.T) {
	c, home := claudeEnv(t, nil)
	cf := filepath.Join(home, ".claude", ".credentials.json")
	writeFile(t, cf, credDoc("t", time.Now().Add(-time.Hour), ""))
	cred, err := c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrExpired)
	assert.Equal(t, Cred{Fingerprint: newCred("t", Identity{}, "", nil).Fingerprint}, cred, "which token it is, never the token")
	require.NoError(t, os.Remove(cf))
	_, err = c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrNoLogin, "no keychain runner: no credential, never the real keychain")
	writeFile(t, cf, `{"claudeAiOauth":{"accessToken":""}}`)
	_, err = c.Credential(context.Background())
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin, "a file that cannot be read does not say that nobody is logged in")

	c, home = claudeEnv(t, func(context.Context, string) ([]byte, error) { return nil, errors.New("locked") })
	writeFile(t, filepath.Join(home, ".claude", ".credentials.json"), credDoc("t", time.Now().Add(-time.Hour), ""))
	_, err = c.Credential(context.Background())
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrExpired, "the locked keychain may hold a good login")
	require.NoError(t, os.Remove(filepath.Join(home, ".claude", ".credentials.json")))
	_, err = c.Credential(context.Background())
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin, "nor does a locked keychain")
}

// Exit 36 is a daemon outside the desktop login (started over ssh): the log needs the number to tell it from a timeout.
func TestClaudeLockedKeychainNamesTheExitStatus(t *testing.T) {
	c, home := claudeEnv(t, func(context.Context, string) ([]byte, error) { return nil, errors.New("sentinel: exit status 36") })
	require.NoError(t, os.Remove(filepath.Join(home, ".claude", ".credentials.json")))
	_, err := c.Credential(context.Background())
	assert.EqualError(t, err, "quota: cannot read the keychain, exit status 36")
	c, home = claudeEnv(t, func(context.Context, string) ([]byte, error) { return nil, errors.New("sentinel") })
	require.NoError(t, os.Remove(filepath.Join(home, ".claude", ".credentials.json")))
	_, err = c.Credential(context.Background())
	assert.EqualError(t, err, "quota: cannot read the keychain")
}

func TestClaudeExpiredInOneStoreOnly(t *testing.T) {
	keychain := credDoc("keychain-token", time.Now().Add(time.Hour), "")
	c, home := claudeEnv(t, func(context.Context, string) ([]byte, error) { return []byte(keychain), nil })
	writeFile(t, filepath.Join(home, ".claude", ".credentials.json"), credDoc("file-token", time.Now().Add(-48*time.Hour), ""))
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "keychain-token", cred.Token)

	keychain = credDoc("keychain-token", time.Now().Add(-time.Hour), "")
	cred, err = c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrExpired)
	assert.Equal(t, newCred("keychain-token", Identity{}, "", nil).Fingerprint, cred.Fingerprint, "the one that expired last")
	assert.Empty(t, cred.Token)
}

func TestClaudeTwoDifferentTokensCannotBeToldApart(t *testing.T) {
	c, home := claudeEnv(t, func(context.Context, string) ([]byte, error) {
		return []byte(credDoc("keychain-token", time.Now().Add(5*time.Hour), "")), nil
	})
	cf := filepath.Join(home, ".claude", ".credentials.json")
	writeFile(t, cf, credDoc("file-token", time.Now().Add(time.Hour), ""))
	_, err := c.Credential(context.Background())
	require.Error(t, err, "either may belong to another account")
	assert.NotErrorIs(t, err, ErrNoLogin)
	assert.NotContains(t, err.Error(), "token")

	writeFile(t, cf, credDoc("keychain-token", time.Now().Add(time.Hour), ""))
	cred, err := c.Credential(context.Background())
	require.NoError(t, err, "the same token twice is one login")
	assert.Equal(t, "keychain-token", cred.Token)
}

func TestClaudeKeychainCredential(t *testing.T) {
	run := func(context.Context, string) ([]byte, error) {
		return []byte(credDoc("keychain-token", time.Now().Add(5*time.Hour), "")), nil
	}
	c, home := claudeEnv(t, run)
	writeFile(t, filepath.Join(home, ".claude", ".credentials.json"), `{"claudeAiOauth":{"accessToken":""}}`) // as air26 has it
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "keychain-token", cred.Token)
	assert.Equal(t, "max", cred.Plan, "no max_Nx tier: the plain subscription type")
}

func TestClaudeLoginChangedWhileReading(t *testing.T) {
	var home string
	run := func(context.Context, string) ([]byte, error) {
		writeFile(t, filepath.Join(home, ".claude.json"), `{"oauthAccount":{"accountUuid":"`+uuidO+`","organizationUuid":"`+uuidO+`"}}`)
		return nil, errors.New("rc=44")
	}
	c, h := claudeEnv(t, run)
	home = h
	_, err := c.Credential(context.Background())
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin)
	assert.NotErrorIs(t, err, ErrExpired)
}

func TestClaudeFetchSendsTheRightRequestAndParses(t *testing.T) {
	var hdr http.Header
	var path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr, path = r.Header.Clone(), r.URL.Path
		fmt.Fprint(w, claudeSample)
	}))
	defer srv.Close()
	c, _ := claudeEnv(t, nil)
	c.BaseURL = srv.URL
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	r, err := c.Fetch(context.Background(), cred)
	require.NoError(t, err)
	assert.Equal(t, "/api/oauth/usage", path)
	assert.Equal(t, "Bearer sentinel-token", hdr.Get("Authorization"))
	assert.Equal(t, "oauth-2025-04-20", hdr.Get("anthropic-beta"))
	assert.Contains(t, hdr.Get("User-Agent"), "claude-code/")

	assert.Equal(t, "claude", r.Provider)
	assert.Equal(t, "ok", r.State)
	assert.Equal(t, "max_20x", r.Plan)
	require.Len(t, r.Windows, 3)
	assert.Equal(t, Window{Kind: "5h", Minutes: 300, PercentUsed: 37.5, ResetsAt: time.Date(2026, 12, 21, 18, 0, 0, 0, time.UTC).UnixMilli(), At: r.Windows[0].At}, r.Windows[0])
	assert.Equal(t, Window{Kind: "7d", Minutes: 10080, PercentUsed: 12, ResetsAt: 1766900000000, At: r.Windows[1].At}, r.Windows[1])
	assert.Equal(t, "model", r.Windows[2].Kind)
	assert.Equal(t, "Fable", r.Windows[2].Label)
	assert.Equal(t, 10080, r.Windows[2].Minutes)
	require.Len(t, r.Balances, 1)
	b := r.Balances[0]
	assert.Equal(t, "extra_usage", b.Kind)
	assert.Equal(t, 15.0, *b.Used)
	assert.Equal(t, 200.0, *b.Limit)
	assert.Equal(t, "USD", b.Currency)
}

func parseBody(t *testing.T, body string) Reading {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()
	c, _ := claudeEnv(t, nil)
	c.BaseURL = srv.URL
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	r, err := c.Fetch(context.Background(), cred)
	require.NoError(t, err)
	return r
}

func TestClaudeParseIsLenient(t *testing.T) {
	r := parseBody(t, `{"five_hour":null,"seven_day":{"used_percentage":55,"resets_at":1766900000000},"fable_weekly":{"utilization":3,"resets_at":1766900000}}`)
	require.Len(t, r.Windows, 2, "a null window is absent, not 0")
	assert.Equal(t, "7d", r.Windows[0].Kind)
	assert.Equal(t, int64(1766900000000), r.Windows[0].ResetsAt, "milliseconds stay milliseconds")
	assert.Equal(t, "Fable", r.Windows[1].Label)

	r = parseBody(t, `{"five_hour":{"resets_at":1766900000},"seven_day":{"utilization":-1},"limits":[{"kind":"weekly_scoped","percent":1,"scope":{"model":{"display_name":"Fable"}}}],"fable_weekly":{"utilization":9}}`)
	require.Len(t, r.Windows, 1, "no percent / out of range: only that window goes; limits win over the fallback names")
	assert.Equal(t, 1.0, r.Windows[0].PercentUsed)

	r = parseBody(t, `{"five_hour":{"utilization":104}}`)
	require.Len(t, r.Windows, 1, "over the limit is full, not absent")
	assert.Equal(t, 100.0, r.Windows[0].PercentUsed)

	r = parseBody(t, `{"extra_usage":{"is_enabled":true,"monthly_limit":5000,"used_credits":250,"currency":"USD"}}`)
	require.Len(t, r.Balances, 1)
	assert.Equal(t, 2.5, *r.Balances[0].Used)
	assert.Equal(t, 50.0, *r.Balances[0].Limit)

	assert.Empty(t, parseBody(t, `{"spend":{"enabled":false},"extra_usage":{"is_enabled":true,"monthly_limit":1}}`).Balances, "spend wins; disabled with no balance prints nothing")
	r = parseBody(t, `{"spend":{"enabled":true,"used":{"amount_minor":5,"currency":"USD","exponent":9},"balance":{"amount_minor":700,"currency":"USD"}}}`)
	require.Len(t, r.Balances, 1)
	assert.Nil(t, r.Balances[0].Used, "exponent outside 0-6 drops the amount")
	assert.Equal(t, 7.0, *r.Balances[0].Remaining)
}

func TestClaudeFetchErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) }))
	defer srv.Close()
	c, _ := claudeEnv(t, nil)
	c.BaseURL = srv.URL
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	_, err = c.Fetch(context.Background(), cred)
	var he *HTTPError
	require.ErrorAs(t, err, &he)
	assert.Equal(t, 401, he.Status)
}

func TestClaudeKeychainService(t *testing.T) {
	assert.Equal(t, "Claude Code-credentials", ClaudeKeychainService("/h", "/h/.claude"))
	other := "/data/accounts/claude/0a1b2c3d"
	sum := sha256.Sum256([]byte(other))
	want := "Claude Code-credentials-" + hex.EncodeToString(sum[:])[:8]
	assert.Equal(t, want, ClaudeKeychainService("/h", other))
	assert.Len(t, want, len("Claude Code-credentials-")+8)
	assert.Equal(t, want, NewClaude("/h", other, "", nil).reader.Service)
}

// #4078: an expired login is only said of the account checked after the read, like every other answer.
func TestClaudeExpiredButTheLoginChangedWhileReading(t *testing.T) {
	var home string
	c, h := claudeEnv(t, func(context.Context, string) ([]byte, error) {
		writeFile(t, filepath.Join(home, ".claude.json"), `{"oauthAccount":{"accountUuid":"b0000000-0000-0000-0000-000000000000","organizationUuid":"o"}}`) // a new login lands during the read
		return []byte(credDoc("keychain-token", time.Now().Add(-time.Hour), "")), nil
	})
	home = h
	writeFile(t, filepath.Join(home, ".claude", ".credentials.json"), credDoc("file-token", time.Now().Add(-48*time.Hour), ""))
	_, err := c.Credential(context.Background())
	assert.NotErrorIs(t, err, ErrExpired)
	assert.ErrorContains(t, err, "changed while reading")
}
