package quota

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func grokEnv(t *testing.T, auth string) *Grok {
	t.Helper()
	home := t.TempDir()
	if auth != "" {
		writeFile(t, filepath.Join(home, "auth.json"), auth)
	}
	return NewGrok(home, "host-1")
}

func grokAuthEntry(key, extra string) string {
	return fmt.Sprintf(`{"key":%q,"user_id":"u-raw-1","team_id":"t-1","email":"grok@example.com"%s}`, key, extra)
}

func TestGrokLoginStates(t *testing.T) {
	ctx := context.Background()
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	past := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)

	g := grokEnv(t, `{"https://auth.x.ai":`+grokAuthEntry("tok-a", `,"expires_at":"`+future+`"`)+`}`)
	id, err := g.Account()
	require.NoError(t, err)
	assert.Equal(t, AccountKey("grok", "u-raw-1/t-1"), id.AccountID)
	assert.Equal(t, "grok@example.com", id.Label)
	assert.NotContains(t, id.AccountID, "u-raw")
	cred, err := g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "tok-a", cred.Token)
	assert.Equal(t, id, cred.Identity)

	// no user_id: the account is scoped to this host
	g = grokEnv(t, `{"https://auth.x.ai":{"key":"tok-a"}}`)
	id, err = g.Account()
	require.NoError(t, err)
	assert.Equal(t, AccountKey("grok", "host:host-1:"+g.GrokHome), id.AccountID)

	// the issuer with a suffix counts; a fresh one wins over an expired one whatever the key order
	g = grokEnv(t, `{"https://auth.x.ai":`+grokAuthEntry("tok-old", `,"expires_at":"`+past+`"`)+`,"https://auth.x.ai::b":`+grokAuthEntry("tok-new", `,"expires_at":"`+future+`"`)+`}`)
	cred, err = g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "tok-new", cred.Token)

	// only expired ones: the first by key, and it is expired
	g = grokEnv(t, `{"https://auth.x.ai":`+grokAuthEntry("tok-old", `,"expires_at":"`+past+`"`)+`}`)
	_, err = g.Account()
	require.NoError(t, err)
	cred, err = g.Credential(ctx)
	assert.ErrorIs(t, err, ErrExpired)
	assert.Equal(t, Cred{Fingerprint: newCred("tok-old", Identity{}, "", nil).Fingerprint}, cred)

	// an expiry that does not parse is sent as is
	g = grokEnv(t, `{"https://auth.x.ai":`+grokAuthEntry("tok-a", `,"expires_at":"soon"`)+`}`)
	cred, err = g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "tok-a", cred.Token)

	// a broken entry does not hide a good one; other issuers and the Cursor session are not asked
	g = grokEnv(t, `{"https://auth.x.ai::a":{"key":42},"https://auth.x.ai::b":`+grokAuthEntry("tok-b", ``)+`,"https://other.example":`+grokAuthEntry("tok-o", ``)+`}`)
	cred, err = g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "tok-b", cred.Token)
	for _, doc := range []string{`{"cursor::session":` + grokAuthEntry("tok-c", ``) + `}`, `{"https://other.example":` + grokAuthEntry("tok-o", ``) + `}`,
		`{"https://auth.x.ai":{"key":""}}`, `{}`} {
		g = grokEnv(t, doc)
		_, err = g.Account()
		assert.ErrorIs(t, err, ErrNoLogin, doc)
		_, err = g.Credential(ctx)
		assert.ErrorIs(t, err, ErrNoLogin, doc)
	}

	_, err = grokEnv(t, "").Account()
	assert.ErrorIs(t, err, ErrNoLogin)
	g = grokEnv(t, `{"https://auth.x.ai":{"key":"half-writ`)
	_, err = g.Account()
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin)
	assert.NotContains(t, err.Error(), "half-writ")
	assert.NotContains(t, err.Error(), g.GrokHome)
}

type grokReq struct{ path, query string }

// grokServer answers the n-th request with replies[n] (the last one repeats) and records what came in.
func grokServer(t *testing.T, g *Grok, replies ...func(w http.ResponseWriter)) (*[]grokReq, *[]http.Header) {
	t.Helper()
	var mu sync.Mutex
	var reqs []grokReq
	var heads []http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := len(reqs)
		reqs = append(reqs, grokReq{r.Method + " " + r.URL.Path, r.URL.RawQuery})
		heads = append(heads, r.Header.Clone())
		mu.Unlock()
		replies[min(n, len(replies)-1)](w)
	}))
	t.Cleanup(srv.Close)
	g.BaseURL = srv.URL
	return &reqs, &heads
}

func body(s string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) { fmt.Fprint(w, s) }
}

func status(code int) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) { w.WriteHeader(code) }
}

func grokFetch(t *testing.T, replies ...func(w http.ResponseWriter)) (Reading, error, []grokReq, []http.Header) {
	t.Helper()
	g := grokEnv(t, `{"https://auth.x.ai":`+grokAuthEntry("tok-a", ``)+`}`)
	reqs, heads := grokServer(t, g, replies...)
	cred, err := g.Credential(context.Background())
	require.NoError(t, err)
	r, err := g.Fetch(context.Background(), cred)
	return r, err, *reqs, *heads
}

func TestGrokFetchPercentWeeklyAndMonthly(t *testing.T) {
	end := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
	for name, in := range map[string]string{
		"wrapped": `{"config":{"creditUsagePercent":42.5,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":"2026-12-28T00:00:00Z"},"subscriptionTier":"SUBSCRIPTION_TIER_SUPER_GROK"}}`,
		"flat":    `{"creditUsagePercent":42.5,"billingPeriodEnd":"2026-12-28T00:00:00Z","subscriptionTier":"SUBSCRIPTION_TIER_SUPER_GROK"}`,
	} {
		r, err, reqs, heads := grokFetch(t, body(in))
		require.NoError(t, err, name)
		require.Len(t, reqs, 1, name)
		assert.Equal(t, grokReq{"GET /v1/billing", "format=credits"}, reqs[0])
		assert.Equal(t, "Bearer tok-a", heads[0].Get("Authorization"))
		assert.Equal(t, "xai-grok-cli", heads[0].Get("X-Xai-Token-Auth"))
		assert.Equal(t, "u-raw-1", heads[0].Get("x-userid"))
		assert.Equal(t, "application/json", heads[0].Get("Accept"))
		assert.NotContains(t, strings.ToLower(heads[0].Get("User-Agent")), "purdex")
		assert.Equal(t, "ok", r.State, name)
		assert.Equal(t, "super_grok", r.Plan, name)
		require.Len(t, r.Windows, 1, name)
		assert.Equal(t, "7d", r.Windows[0].Kind)
		assert.Equal(t, 10080, r.Windows[0].Minutes)
		assert.Equal(t, 42.5, r.Windows[0].PercentUsed)
		assert.Equal(t, end.UnixMilli(), r.Windows[0].ResetsAt)
	}

	r, err, _, _ := grokFetch(t, body(`{"creditUsagePercent":250,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_MONTHLY"}}`))
	require.NoError(t, err)
	require.Len(t, r.Windows, 1)
	assert.Equal(t, "30d", r.Windows[0].Kind)
	assert.Equal(t, 43200, r.Windows[0].Minutes)
	assert.Equal(t, 100.0, r.Windows[0].PercentUsed, "clamped")
	assert.Zero(t, r.Windows[0].ResetsAt)

	r, err, _, _ = grokFetch(t, body(`{"creditUsagePercent":-1}`), body(`{}`))
	require.NoError(t, err)
	assert.Empty(t, r.Windows, "a negative percent is no percent")
}

func TestGrokFetchMonthlyBudget(t *testing.T) {
	for name, in := range map[string]string{
		"numbers": `{"monthlyLimit":{"val":200},"used":{"val":50},"billingPeriodEnd":"2026-12-28T00:00:00Z"}`,
		"strings": `{"config":{"monthlyLimit":{"val":"200"},"used":{"val":"50"}}}`,
	} {
		r, err, reqs, _ := grokFetch(t, body(in))
		require.NoError(t, err, name)
		assert.Len(t, reqs, 1, name)
		require.Len(t, r.Windows, 1, name)
		assert.Equal(t, "30d", r.Windows[0].Kind)
		assert.Equal(t, 25.0, r.Windows[0].PercentUsed)
	}
}

func TestGrokFetchFallbackView(t *testing.T) {
	// credits view has nothing usable (limit 0): the default view is asked once, and it is judged by the same rules
	r, err, reqs, _ := grokFetch(t, body(`{"monthlyLimit":{"val":0},"used":{"val":0}}`),
		body(`{"subscriptionTier":"SUBSCRIPTION_TIER_PRO","monthlyLimit":{"val":100},"used":{"val":10}}`))
	require.NoError(t, err)
	require.Len(t, reqs, 2)
	assert.Equal(t, grokReq{"GET /v1/billing", ""}, reqs[1])
	require.Len(t, r.Windows, 1)
	assert.Equal(t, 10.0, r.Windows[0].PercentUsed)
	assert.Equal(t, "pro", r.Plan, "the tier is taken from the response that has it")

	// the credits view's own tier wins
	r, err, _, _ = grokFetch(t, body(`{"subscriptionTier":"SUBSCRIPTION_TIER_FREE"}`), body(`{"subscriptionTier":"SUBSCRIPTION_TIER_PRO","creditUsagePercent":3}`))
	require.NoError(t, err)
	assert.Equal(t, "free", r.Plan)
	require.Len(t, r.Windows, 1)

	// the fallback fails: that error, not "no quota"
	_, err, reqs, _ = grokFetch(t, body(`{}`), status(500))
	var he *HTTPError
	require.ErrorAs(t, err, &he)
	assert.Equal(t, 500, he.Status)
	assert.Len(t, reqs, 2)

	// neither has anything: ok with no window, and never a third request
	r, err, reqs, _ = grokFetch(t, body(`{}`), body(`{}`))
	require.NoError(t, err)
	assert.Equal(t, "ok", r.State)
	assert.Empty(t, r.Windows)
	assert.Len(t, reqs, 2)
}

func TestGrokFetchFailureSendsOneRequest(t *testing.T) {
	for _, code := range []int{401, 403, 429, 500} {
		_, err, reqs, _ := grokFetch(t, status(code))
		var he *HTTPError
		require.ErrorAs(t, err, &he, code)
		assert.Equal(t, code, he.Status)
		assert.Len(t, reqs, 1, "a failed first request ends the round")
	}
	_, err, reqs, _ := grokFetch(t, body(`not json`))
	require.Error(t, err)
	assert.Len(t, reqs, 1)
	assert.False(t, strings.Contains(err.Error(), "not json"))
}

// A field that changes its type only loses itself; above all it never reads as 0% used.
func TestGrokFieldOfAnotherType(t *testing.T) {
	g := grokEnv(t, `{"https://auth.x.ai":{"key":"tok-a","user_id":"u-raw-1","team_id":7,"expires_at":1766900000}}`)
	cred, err := g.Credential(context.Background())
	require.NoError(t, err, "an expiry of another type is not a missing login")
	assert.Equal(t, "tok-a", cred.Token)

	for name, in := range map[string]string{
		"tier and period": `{"creditUsagePercent":42.5,"subscriptionTier":{"id":1},"currentPeriod":"weekly"}`,
		"budget":          `{"config":{"monthlyLimit":5,"used":[],"creditUsagePercent":"42.5"}}`,
	} {
		r, err, reqs, _ := grokFetch(t, body(in))
		require.NoError(t, err, name)
		assert.Len(t, reqs, 1, name)
		require.Len(t, r.Windows, 1, name)
		assert.Equal(t, 42.5, r.Windows[0].PercentUsed, name)
	}
	for _, pct := range []string{`"plenty"`, `{}`, `true`, `null`, `""`} {
		r, err, reqs, _ := grokFetch(t, body(`{"creditUsagePercent":`+pct+`}`), body(`{}`))
		require.NoError(t, err, pct)
		assert.Len(t, reqs, 2, pct)
		assert.Empty(t, r.Windows, pct)
	}
	for _, doc := range []string{`[]`, `null`} { // null decodes into a map without an error
		_, err, reqs, _ := grokFetch(t, body(doc))
		require.Error(t, err, "not an object: not an answer")
		assert.Len(t, reqs, 1)
		_, err = grokEnv(t, doc).Account()
		require.Error(t, err)
		assert.NotErrorIs(t, err, ErrNoLogin, "a login file that is not an object is broken, not logged out")
	}
}

func TestGrokNoUserIDSendsNoUserHeader(t *testing.T) {
	g := grokEnv(t, `{"https://auth.x.ai":{"key":"tok-a"}}`)
	_, heads := grokServer(t, g, body(`{"creditUsagePercent":1}`))
	cred, err := g.Credential(context.Background())
	require.NoError(t, err)
	_, err = g.Fetch(context.Background(), cred)
	require.NoError(t, err)
	_, has := (*heads)[0]["X-Userid"]
	assert.False(t, has)
}
