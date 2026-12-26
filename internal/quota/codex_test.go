package quota

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func jwt(payload string) string {
	e := base64.RawURLEncoding.EncodeToString
	return e([]byte(`{"alg":"none"}`)) + "." + e([]byte(payload)) + ".sig"
}

func codexEnv(t *testing.T, auth string) (*Codex, string) {
	t.Helper()
	home := t.TempDir()
	writeFile(t, filepath.Join(home, "auth.json"), auth)
	return NewCodex(home, "host-1"), home
}

func chatgptAuth(mode, exp string) string {
	return fmt.Sprintf(`{%s"tokens":{"access_token":%q,"id_token":%q,"account_id":"acct-raw-1"}}`, mode,
		jwt(fmt.Sprintf(`{"exp":%s}`, exp)), jwt(`{"email":"codex@example.com"}`))
}

func TestCodexLoginStates(t *testing.T) {
	future := fmt.Sprint(time.Now().Add(time.Hour).Unix())
	for _, mode := range []string{`"auth_mode":"chatgpt",`, `"auth_mode":"chatgptAuthTokens",`, ``} {
		c, _ := codexEnv(t, chatgptAuth(mode, future))
		id, err := c.Account()
		require.NoError(t, err, mode)
		assert.Equal(t, AccountKey("codex", "acct-raw-1"), id.AccountID)
		assert.Equal(t, "codex@example.com", id.Label)
		cred, err := c.Credential(context.Background())
		require.NoError(t, err, mode)
		assert.Equal(t, id, cred.Identity)
		assert.NotContains(t, id.AccountID, "acct-raw")
	}
	c, _ := codexEnv(t, chatgptAuth(`"auth_mode":"chatgpt",`, fmt.Sprint(time.Now().Add(-time.Hour).Unix())))
	cred, err := c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrExpired)
	assert.Len(t, cred.Fingerprint, 16)
	assert.Empty(t, cred.Token)

	c, _ = codexEnv(t, `{"auth_mode":"apikey","OPENAI_API_KEY":"sk-sentinel"}`)
	id, err := c.Account()
	require.NoError(t, err)
	assert.Equal(t, AccountKey("codex", "host:host-1:"+c.CodexHome), id.AccountID, "an API key has no account: host scope")
	_, err = c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrAPIKey)
	c, _ = codexEnv(t, `{"OPENAI_API_KEY":"sk-sentinel"}`)
	_, err = c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrAPIKey)

	c, _ = codexEnv(t, `{}`)
	_, err = c.Account()
	assert.ErrorIs(t, err, ErrNoLogin)
	c, _ = codexEnv(t, `{"tokens":{"access_token":"half-writ`)
	_, err = c.Account()
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin, "a broken file does not say that nobody is logged in")
	assert.NotContains(t, err.Error(), "half-writ")
	c = NewCodex(t.TempDir(), "h")
	_, err = c.Credential(context.Background())
	assert.ErrorIs(t, err, ErrNoLogin)

	c, _ = codexEnv(t, `{"tokens":{"access_token":"opaque","id_token":"not a jwt"}}`)
	id, err = c.Account()
	require.NoError(t, err)
	assert.Empty(t, id.Label, "an unreadable id_token only loses the label")
	assert.Equal(t, AccountKey("codex", "host:host-1:"+c.CodexHome), id.AccountID, "no account_id: host scope")
}

func codexFetch(t *testing.T, body string) (Reading, http.Header, string) {
	t.Helper()
	var hdr http.Header
	var path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr, path = r.Header.Clone(), r.URL.Path
		fmt.Fprint(w, body)
	}))
	defer srv.Close()
	c, _ := codexEnv(t, chatgptAuth("", fmt.Sprint(time.Now().Add(time.Hour).Unix())))
	c.BaseURL = srv.URL
	cred, err := c.Credential(context.Background())
	require.NoError(t, err)
	r, err := c.Fetch(context.Background(), cred)
	require.NoError(t, err)
	return r, hdr, path
}

// The shape measured on the real endpoint: one 7-day window and a null secondary one.
func TestCodexMeasuredShape(t *testing.T) {
	r, hdr, path := codexFetch(t, `{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":42,"limit_window_seconds":604800,"reset_after_seconds":100,"reset_at":1766900000},
		"secondary_window":null},"credits":{"has_credits":false,"unlimited":false,"balance":"0"},"spend_control":{"individual_limit":null}}`)
	assert.Equal(t, "/backend-api/wham/usage", path)
	assert.Equal(t, "acct-raw-1", hdr.Get("ChatGPT-Account-Id"))
	assert.NotContains(t, strings.ToLower(hdr.Get("User-Agent")), "purdex", "no product name goes to the provider")
	assert.Equal(t, "application/json", hdr.Get("Accept"))
	assert.Regexp(t, "^Bearer ey", hdr.Get("Authorization"))
	assert.Equal(t, "codex", r.Provider)
	assert.Equal(t, "plus", r.Plan)
	assert.Equal(t, "ok", r.State)
	require.Len(t, r.Windows, 1)
	assert.Equal(t, Window{Kind: "7d", Minutes: 10080, PercentUsed: 42, ResetsAt: 1766900000000, At: r.Windows[0].At}, r.Windows[0])
	assert.Empty(t, r.Balances)
}

func TestCodexTwoWindowsCreditsAndMonthly(t *testing.T) {
	odd, _, _ := codexFetch(t, `{"plan_type":7,"credits":{"has_credits":"yes"},"spend_control":[],
		"rate_limit":{"primary_window":{"used_percent":10,"limit_window_seconds":18000,"reset_at":1766900000000},
		"secondary_window":{"used_percent":20,"limit_window_seconds":604800,"reset_at":9223372036854775807}}}`)
	require.Len(t, odd.Windows, 2, "a field of another type only loses itself")
	assert.Equal(t, int64(1766900000000), odd.Windows[0].ResetsAt, "milliseconds stay milliseconds")
	assert.Zero(t, odd.Windows[1].ResetsAt, "an impossible time is no time")
	assert.Empty(t, odd.Balances)

	over, _, _ := codexFetch(t, `{"rate_limit":{"primary_window":{"used_percent":101,"limit_window_seconds":18000}}}`)
	require.Len(t, over.Windows, 1, "over the limit is full, not absent")
	assert.Equal(t, 100.0, over.Windows[0].PercentUsed)

	r, _, _ := codexFetch(t, `{"rate_limit":{"primary_window":{"used_percent":10,"limit_window_seconds":18000,"reset_at":1766900000},
		"secondary_window":{"used_percent":20,"limit_window_seconds":604800,"reset_at":1767500000}},
		"credits":{"has_credits":true,"unlimited":false,"balance":"12.5"},"spend_control":{"individual_limit":{"remaining_percent":40}}}`)
	require.Len(t, r.Windows, 2, "the monthly window is only for an account with no other window")
	assert.Equal(t, "5h", r.Windows[0].Kind)
	assert.Equal(t, "7d", r.Windows[1].Kind)
	require.Len(t, r.Balances, 1)
	assert.Equal(t, Balance{Kind: "credits", Remaining: r.Balances[0].Remaining}, r.Balances[0])
	assert.Equal(t, 12.5, *r.Balances[0].Remaining)

	r, _, _ = codexFetch(t, `{"rate_limit":{"primary_window":null,"secondary_window":null},"credits":{"has_credits":false,"unlimited":true,"balance":7},
		"spend_control":{"individual_limit":{"remaining_percent":40}}}`)
	require.Len(t, r.Windows, 1)
	assert.Equal(t, "30d", r.Windows[0].Kind)
	assert.Equal(t, 60.0, r.Windows[0].PercentUsed)
	require.Len(t, r.Balances, 1)
	assert.True(t, r.Balances[0].Unlimited)
	assert.Equal(t, 7.0, *r.Balances[0].Remaining, "a number balance too")
}

func TestCodexIdentity_IsHostScopedWithoutAnAccountId(t *testing.T) {
	c, _ := codexEnv(t, chatgptAuth("", "9999999999"))
	id, err := c.Account()
	require.NoError(t, err)
	assert.False(t, IsHostScoped(id))
	c, _ = codexEnv(t, `{"tokens":{"access_token":"FAKE-TOKEN-do-not-leak"}}`)
	id, err = c.Account()
	require.NoError(t, err)
	assert.True(t, IsHostScoped(id))
}
