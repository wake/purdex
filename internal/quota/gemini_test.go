package quota

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const leak = "sentinel-leak-7c1e"

type gemReq struct {
	method, path, body string
	head               http.Header
}

type gem struct {
	t        *testing.T
	g        *Gemini
	clk      time.Time
	reqs     *[]gemReq
	finds    int
	credPath string
}

func (e *gem) calls() []string {
	var out []string
	for _, r := range *e.reqs {
		out = append(out, r.path)
	}
	return out
}

func creds(access, refresh string, expiry time.Time) string {
	return fmt.Sprintf(`{"access_token":%q,"refresh_token":%q,"expiry_date":%d,"scope":"x","token_type":"Bearer"}`, access, refresh, expiry.UnixMilli())
}

// gemEnv writes the login files (a minute old, unless the test says otherwise) and points the source at a fake server; answer(n, req) is
// the reply to a request, nil for the default.
func gemEnv(t *testing.T, credsJSON, accounts string, answer func(r gemReq, w http.ResponseWriter) bool) *gem {
	t.Helper()
	home := t.TempDir()
	e := &gem{t: t, clk: time.Now(), credPath: filepath.Join(home, ".gemini", "oauth_creds.json")}
	if credsJSON != "" {
		writeFile(t, e.credPath, credsJSON)
	}
	if accounts != "" {
		writeFile(t, filepath.Join(home, ".gemini", "google_accounts.json"), accounts)
	}
	old := time.Now().Add(-time.Minute)
	for _, f := range []string{e.credPath, filepath.Join(home, ".gemini", "google_accounts.json")} {
		_ = os.Chtimes(f, old, old)
	}
	var mu sync.Mutex
	var reqs []gemReq
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		req := gemReq{r.Method, r.URL.Path, string(b), r.Header.Clone()}
		mu.Lock()
		reqs = append(reqs, req)
		mu.Unlock()
		if answer != nil && answer(req, w) {
			return
		}
		switch r.URL.Path {
		case "/token":
			fmt.Fprint(w, `{"access_token":"minted-1","expires_in":3600,"token_type":"Bearer"}`)
		case "/v1internal:loadCodeAssist":
			fmt.Fprint(w, `{"cloudaicompanionProject":"proj-1","currentTier":{"name":"Free"},"paidTier":{"name":"Google AI Pro"}}`)
		default:
			fmt.Fprint(w, `{"buckets":[{"modelId":"gemini-2.5-pro","remainingFraction":0.75,"resetTime":"2026-12-22T00:00:00Z"}]}`)
		}
	}))
	t.Cleanup(srv.Close)
	e.reqs = &reqs
	e.g = NewGemini(home, "host-1")
	e.g.BaseURL, e.g.TokenURL = srv.URL, srv.URL+"/token"
	e.g.Now = func() time.Time { return e.clk }
	e.g.FindClient = func() (string, string, bool) { e.finds++; return fakeClientID, fakeClientSecret, true }
	return e
}

func (e *gem) round() (Reading, error) {
	e.t.Helper()
	cred, err := e.g.Credential(context.Background())
	if err != nil {
		return Reading{}, err
	}
	return e.g.Fetch(context.Background(), cred)
}

func reply(code int, body string) func(gemReq, http.ResponseWriter) bool {
	return func(r gemReq, w http.ResponseWriter) bool {
		if r.path == "/token" {
			w.WriteHeader(code)
			fmt.Fprint(w, body)
			return true
		}
		return false
	}
}

func atPath(path string, code int, body string) func(gemReq, http.ResponseWriter) bool {
	return func(r gemReq, w http.ResponseWriter) bool {
		if r.path != path {
			return false
		}
		w.WriteHeader(code)
		fmt.Fprint(w, body)
		return true
	}
}

func TestGeminiLoginStates(t *testing.T) {
	ctx := context.Background()
	exp := time.Now().Add(time.Hour)
	good := creds("acc", "ref", exp)

	e := gemEnv(t, good, `{"active":"User@Example.com","old":["x@example.com"]}`, nil)
	id, err := e.g.Account()
	require.NoError(t, err)
	assert.Equal(t, AccountKey("gemini", "user@example.com"), id.AccountID)
	assert.Equal(t, "User@Example.com", id.Label)
	cred, err := e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "acc", cred.Token)
	assert.Equal(t, id, cred.Identity)
	assert.Empty(t, *e.reqs, "Credential sends nothing")

	// the same email is the same account on another host, whatever the case; without an email each host is its own
	e2 := gemEnv(t, good, `{"active":"user@example.com"}`, nil)
	e2.g.HostID = "host-2"
	id2, err := e2.g.Account()
	require.NoError(t, err)
	assert.Equal(t, id.AccountID, id2.AccountID)
	for name, accounts := range map[string]string{"no file": "", "no active": `{"old":[]}`, "active of another type": `{"active":7}`} {
		a, b := gemEnv(t, good, accounts, nil), gemEnv(t, good, accounts, nil)
		b.g.HostID = "host-2"
		ia, err := a.g.Account()
		require.NoError(t, err, name)
		ib, err := b.g.Account()
		require.NoError(t, err, name)
		assert.NotEqual(t, ia.AccountID, ib.AccountID, name)
		assert.Empty(t, ia.Label, name)
		assert.Equal(t, AccountKey("gemini", "host:host-1:"+filepath.Join(a.g.Home, ".gemini")), ia.AccountID, name)
	}

	// no login
	for name, doc := range map[string]string{"no file": "", "no tokens": `{"scope":"x"}`, "empty tokens": `{"access_token":"","refresh_token":""}`} {
		e := gemEnv(t, doc, "", nil)
		_, err := e.g.Account()
		assert.ErrorIs(t, err, ErrNoLogin, name)
		_, err = e.g.Credential(ctx)
		assert.ErrorIs(t, err, ErrNoLogin, name)
	}

	// broken files are not "logged out", and they say nothing of themselves
	for name, e := range map[string]*gem{
		"half-written creds": gemEnv(t, `{"access_token":"half-writ`, "", nil),
		"null creds":         gemEnv(t, `null`, "", nil),
		"array creds":        gemEnv(t, `[]`, "", nil),
		"broken accounts":    gemEnv(t, good, `{"active":"half-writ`, nil),
		"null accounts":      gemEnv(t, good, `null`, nil),
	} {
		for _, call := range []func() error{func() error { _, err := e.g.Account(); return err }, func() error { _, err := e.g.Credential(ctx); return err }} {
			err := call()
			require.Error(t, err, name)
			assert.NotErrorIs(t, err, ErrNoLogin, name)
			assert.NotContains(t, err.Error(), "half-writ", name)
			assert.NotContains(t, err.Error(), e.g.Home, name)
		}
	}

	// a credentials file written just now: the account file is probably still the last login's
	e = gemEnv(t, good, `{"active":"user@example.com"}`, nil)
	now := time.Now()
	require.NoError(t, os.Chtimes(e.credPath, now, now))
	e.clk = now.Add(9 * time.Second)
	_, err = e.g.Account()
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoLogin)
	e.clk = now.Add(11 * time.Second)
	_, err = e.g.Account()
	require.NoError(t, err)
}

func TestGeminiCredentialChoices(t *testing.T) {
	ctx := context.Background()
	e := gemEnv(t, "", `{"active":"u@example.com"}`, nil)
	put := func(doc string) {
		writeFile(t, e.credPath, doc)
		old := time.Now().Add(-time.Minute)
		_ = os.Chtimes(e.credPath, old, old)
	}

	// the file's token with more than a minute left is used as it is, and asks nothing of the client
	put(creds("acc", "ref", e.clk.Add(2*time.Minute)))
	cred, err := e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "acc", cred.Token)
	assert.Equal(t, fingerprint("acc"), cred.Fingerprint)
	assert.Zero(t, e.finds)

	// under a minute left: to be swapped, and the fingerprint is the refresh token's
	put(creds("acc", "ref", e.clk.Add(30*time.Second)))
	cred, err = e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, fingerprint("ref"), cred.Fingerprint)
	assert.Equal(t, 1, e.finds)
	_, err = e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, 1, e.finds, "a client that was found is kept")

	// expired, nothing to swap with
	put(creds("acc", "", e.clk.Add(-time.Hour)))
	cred, err = e.g.Credential(ctx)
	assert.ErrorIs(t, err, ErrExpired)
	assert.Equal(t, Cred{Fingerprint: fingerprint("acc")}, cred)

	// expired, a refresh token but no client: stale on the refresh token, and the client is looked for again next time
	put(creds("acc", "ref", e.clk.Add(-time.Hour)))
	e2 := gemEnv(t, creds("acc", "ref", e.clk.Add(-time.Hour)), `{"active":"u@example.com"}`, nil)
	e2.g.FindClient = func() (string, string, bool) { e2.finds++; return "", "", false }
	for i := 1; i <= 2; i++ {
		cred, err = e2.g.Credential(ctx)
		assert.ErrorIs(t, err, ErrExpired)
		assert.Equal(t, Cred{Fingerprint: fingerprint("ref")}, cred)
		assert.Equal(t, i, e2.finds)
	}

	// a refresh token alone is enough to ask for a new token
	put(`{"refresh_token":"ref"}`)
	cred, err = e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, fingerprint("ref"), cred.Fingerprint)

	// the account changing while the client is looked for: nothing is filed under either
	put(creds("acc", "ref", e.clk.Add(-time.Hour)))
	e.g.FindClient = func() (string, string, bool) {
		writeFile(t, filepath.Join(e.g.Home, ".gemini", "google_accounts.json"), `{"active":"other@example.com"}`)
		return fakeClientID, fakeClientSecret, true
	}
	e.g.client = [2]string{}
	_, err = e.g.Credential(ctx)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrExpired)
	assert.NotErrorIs(t, err, ErrNoLogin)
}

func TestGeminiFullRoundSwapsOnceAndWritesNothing(t *testing.T) {
	e := gemEnv(t, creds("acc", "ref-1", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, nil)
	accPath := filepath.Join(e.g.Home, ".gemini", "google_accounts.json")
	beforeC, _ := os.ReadFile(e.credPath)
	beforeA, _ := os.ReadFile(accPath)

	r, err := e.round()
	require.NoError(t, err)
	assert.Equal(t, []string{"/token", "/v1internal:loadCodeAssist", "/v1internal:retrieveUserQuota"}, e.calls())
	reqs := *e.reqs
	assert.Equal(t, "POST", reqs[0].method)
	assert.Equal(t, "application/x-www-form-urlencoded", reqs[0].head.Get("Content-Type"))
	form, err := url.ParseQuery(reqs[0].body)
	require.NoError(t, err)
	assert.Equal(t, url.Values{"client_id": {fakeClientID}, "client_secret": {fakeClientSecret}, "refresh_token": {"ref-1"}, "grant_type": {"refresh_token"}}, form)
	for i, r := range reqs[1:] {
		assert.Equal(t, "POST", r.method)
		assert.Equal(t, "Bearer minted-1", r.head.Get("Authorization"))
		assert.Equal(t, "application/json", r.head.Get("Content-Type"), i)
	}
	for _, r := range reqs {
		assert.NotContains(t, strings.ToLower(r.head.Get("User-Agent")), "purdex")
	}
	assert.JSONEq(t, `{"metadata":{"ideType":"GEMINI_CLI","pluginType":"GEMINI"}}`, reqs[1].body)
	assert.JSONEq(t, `{"project":"proj-1"}`, reqs[2].body)
	assert.Equal(t, "ok", r.State)
	assert.Equal(t, "Google AI Pro", r.Plan)
	require.Len(t, r.Windows, 1)
	assert.Equal(t, Window{Kind: "model", Label: "2.5-pro", PercentUsed: 25, ResetsAt: time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC).UnixMilli(), At: r.Windows[0].At}, r.Windows[0])

	// the next round uses the token that was swapped in: two requests, no swap
	*e.reqs = nil
	e.clk = e.clk.Add(15 * time.Minute)
	_, err = e.round()
	require.NoError(t, err)
	assert.Equal(t, []string{"/v1internal:loadCodeAssist", "/v1internal:retrieveUserQuota"}, e.calls())
	assert.Equal(t, "Bearer minted-1", (*e.reqs)[0].head.Get("Authorization"))

	// it lasts for expires_in less the minute that is kept in hand, then a new one is asked for
	*e.reqs = nil
	e.clk = e.clk.Add(46 * time.Minute)
	_, err = e.round()
	require.NoError(t, err)
	assert.Equal(t, "/token", e.calls()[0])

	// two swaps later the login files are as they were: they are never written
	afterC, _ := os.ReadFile(e.credPath)
	afterA, _ := os.ReadFile(accPath)
	assert.Equal(t, string(beforeC), string(afterC))
	assert.Equal(t, string(beforeA), string(afterA))

	// another refresh token in the file: what was swapped in for the old one is dropped
	*e.reqs = nil
	writeFile(t, e.credPath, creds("acc", "ref-2", time.Now().Add(-time.Hour)))
	old := time.Now().Add(-time.Minute)
	_ = os.Chtimes(e.credPath, old, old)
	_, err = e.round()
	require.NoError(t, err)
	assert.Equal(t, "/token", e.calls()[0])
	form, _ = url.ParseQuery((*e.reqs)[0].body)
	assert.Equal(t, "ref-2", form.Get("refresh_token"))
}

func TestGeminiMintedTokenWithoutExpiresInLastsAnHour(t *testing.T) {
	e := gemEnv(t, creds("acc", "ref", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, reply(200, `{"access_token":"m"}`))
	_, err := e.round()
	require.NoError(t, err)
	*e.reqs = nil
	e.clk = e.clk.Add(58 * time.Minute)
	_, err = e.round()
	require.NoError(t, err)
	assert.NotContains(t, e.calls(), "/token")
	e.clk = e.clk.Add(2 * time.Minute)
	_, err = e.round()
	require.NoError(t, err)
	assert.Contains(t, e.calls(), "/token")
}

func TestGeminiSwapFailures(t *testing.T) {
	for name, tc := range map[string]struct {
		code   int
		body   string
		status int // the HTTPError status, 0 for any other error
		refuse bool
	}{
		"invalid_grant":           {400, `{"error":"invalid_grant","error_description":"` + leak + `"}`, 401, true},
		"invalid_client":          {400, `{"error":"invalid_client","error_description":"` + leak + `"}`, 0, false},
		"error of another type":   {400, `{"error":{"invalid_grant":"` + leak + `"}}`, 0, false},
		"not json":                {400, `<html>` + leak, 0, false},
		"null":                    {400, `null`, 0, false},
		"unauthorized":            {401, `{"error":"invalid_grant"}`, 0, false},
		"forbidden":               {403, leak, 0, false},
		"rate limited":            {429, leak, 429, false},
		"server error":            {500, leak, 500, false},
		"unavailable":             {503, leak, 503, false},
		"ok without access_token": {200, `{"expires_in":3600,"x":"` + leak + `"}`, 0, false},
		"ok with another type":    {200, `{"access_token":{"a":"` + leak + `"}}`, 0, false},
		"ok but not json":         {200, `<html>` + leak, 0, false},
		"ok and null":             {200, `null`, 0, false},
	} {
		e := gemEnv(t, creds("acc", "ref-"+leak, time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, reply(tc.code, tc.body))
		_, err := e.round()
		require.Error(t, err, name)
		assert.Equal(t, []string{"/token"}, e.calls(), "%s: a failed swap ends the round", name)
		for _, s := range []string{leak, fakeClientSecret, fakeClientID, "acc"} {
			assert.NotContains(t, err.Error(), s, name)
		}
		var he *HTTPError
		if tc.status == 0 {
			assert.NotErrorAs(t, err, &he, name)
			continue
		}
		require.ErrorAs(t, err, &he, name)
		assert.Equal(t, tc.status, he.Status, name)
		if tc.refuse {
			assert.Equal(t, fingerprint("ref-"+leak), he.Refused, name)
		} else {
			assert.Empty(t, he.Refused, name)
		}
	}

	// the answer's size is limited before it is read: what is cut off here would still parse, and say the login was revoked
	e := gemEnv(t, creds("acc", "ref", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, reply(400, `{"error":"invalid_grant"}`+strings.Repeat(" ", 2<<20)))
	_, err := e.round()
	require.Error(t, err)
	var he *HTTPError
	assert.NotErrorAs(t, err, &he)

	// Retry-After goes on to the schedule
	e = gemEnv(t, creds("acc", "ref", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, func(r gemReq, w http.ResponseWriter) bool {
		w.Header().Set("Retry-After", "120")
		w.WriteHeader(429)
		return true
	})
	_, err = e.round()
	require.ErrorAs(t, err, &he)
	assert.True(t, he.HasRetryAfter)
	assert.Equal(t, 2*time.Minute, he.RetryAfter)
}

func TestGeminiLaterStepFailuresStopTheRound(t *testing.T) {
	future := creds("acc", "ref", time.Now().Add(time.Hour))
	stale := creds("acc", "ref", time.Now().Add(-time.Hour))
	acct := `{"active":"u@example.com"}`
	for name, tc := range map[string]struct {
		creds, path string
		code        int
		calls       int
		sent        string // the token the refusal is about
	}{
		"load 401, file token":     {future, "/v1internal:loadCodeAssist", 401, 1, "acc"},
		"load 403, swapped token":  {stale, "/v1internal:loadCodeAssist", 403, 2, "minted-1"},
		"quota 401, swapped token": {stale, "/v1internal:retrieveUserQuota", 401, 3, "minted-1"},
		"quota 403, file token":    {future, "/v1internal:retrieveUserQuota", 403, 2, "acc"},
		"load 429":                 {stale, "/v1internal:loadCodeAssist", 429, 2, ""},
		"quota 500":                {stale, "/v1internal:retrieveUserQuota", 500, 3, ""},
	} {
		e := gemEnv(t, tc.creds, acct, atPath(tc.path, tc.code, leak))
		_, err := e.round()
		var he *HTTPError
		require.ErrorAs(t, err, &he, name)
		assert.Equal(t, tc.code, he.Status, name)
		assert.Len(t, *e.reqs, tc.calls, name)
		assert.NotContains(t, err.Error(), leak, name)
		if tc.sent != "" {
			assert.Equal(t, fingerprint(tc.sent), he.Refused, name)
		}
	}

	// the token that was refused stays in memory, so it is the one the next Credential hands out until it runs out
	e := gemEnv(t, stale, acct, atPath("/v1internal:loadCodeAssist", 401, ""))
	_, err := e.round()
	require.Error(t, err)
	cred, err := e.g.Credential(context.Background())
	require.NoError(t, err)
	assert.Equal(t, fingerprint("minted-1"), cred.Fingerprint, "same fingerprint: the poller does not send it again")
	e.clk = e.clk.Add(2 * time.Hour)
	cred, err = e.g.Credential(context.Background())
	require.NoError(t, err)
	assert.Equal(t, fingerprint("ref"), cred.Fingerprint, "after it ran out, a new one is asked for")
}

func TestGeminiLoadCodeAssistShapes(t *testing.T) {
	future := creds("acc", "ref", time.Now().Add(time.Hour))
	acct := `{"active":"u@example.com"}`
	for name, tc := range map[string]struct{ body, plan string }{
		"paid wins":            {`{"cloudaicompanionProject":"p","paidTier":{"name":"Pro"},"currentTier":{"name":"Free"}}`, "Pro"},
		"current only":         {`{"cloudaicompanionProject":"p","currentTier":{"name":"Free"}}`, "Free"},
		"no tier":              {`{"cloudaicompanionProject":"p"}`, ""},
		"tier of another type": {`{"cloudaicompanionProject":"p","paidTier":"Pro","currentTier":{"name":"Free"}}`, "Free"},
	} {
		e := gemEnv(t, future, acct, atPath("/v1internal:loadCodeAssist", 200, tc.body))
		r, err := e.round()
		require.NoError(t, err, name)
		assert.Equal(t, tc.plan, r.Plan, name)
	}
	for name, body := range map[string]string{"none": `{}`, "empty": `{"cloudaicompanionProject":""}`, "object": `{"cloudaicompanionProject":{"id":"p"}}`, "null": `null`, "array": `[]`} {
		e := gemEnv(t, future, acct, atPath("/v1internal:loadCodeAssist", 200, body))
		_, err := e.round()
		require.Error(t, err, name)
		var he *HTTPError
		assert.NotErrorAs(t, err, &he, name)
		assert.Len(t, *e.reqs, 1, "%s: no project, no quota request", name)
	}
}

func TestGeminiBuckets(t *testing.T) {
	future := creds("acc", "ref", time.Now().Add(time.Hour))
	acct := `{"active":"u@example.com"}`
	run := func(body string) (Reading, error) {
		return gemEnv(t, future, acct, atPath("/v1internal:retrieveUserQuota", 200, body)).round()
	}
	r, err := run(`{"buckets":[
		{"modelId":"gemini-2.5-pro","remainingFraction":0.5,"resetTime":"2026-12-22T01:02:03.5Z"},
		{"modelId":"gemini-2.5-pro","remainingFraction":0.2,"remainingAmount":"4"},
		{"modelId":"gemini-2.5-flash","remainingFraction":1},
		{"modelId":"gemini-3-pro-preview","remainingFraction":0,"resetTime":"soon"},
		{"modelId":"other-model","remainingFraction":"0.25"}]}`)
	require.NoError(t, err)
	got := map[string]Window{}
	for _, w := range r.Windows {
		assert.Equal(t, "model", w.Kind)
		assert.Zero(t, w.Minutes)
		got[w.Label] = w
	}
	require.Len(t, r.Windows, 4)
	assert.InDelta(t, 80, got["2.5-pro"].PercentUsed, 1e-9, "the same model keeps its highest use")
	assert.Zero(t, got["2.5-flash"].PercentUsed)
	assert.Equal(t, 100.0, got["3-pro-preview"].PercentUsed, "a real 0 left is all used")
	assert.Zero(t, got["3-pro-preview"].ResetsAt, "a time that does not parse is left out")
	assert.Equal(t, 75.0, got["other-model"].PercentUsed)
	assert.Equal(t, "2.5-pro", r.Windows[0].Label, "order of first appearance")

	r, err = run(`[{"modelId":"gemini-2.5-pro","remainingFraction":0.9},{"modelId":"gemini-x","remainingFraction":2},{"modelId":"gemini-y","remainingFraction":-1}]`)
	require.NoError(t, err)
	require.Len(t, r.Windows, 3)
	assert.InDelta(t, 10, r.Windows[0].PercentUsed, 1e-9)
	assert.Equal(t, 0.0, r.Windows[1].PercentUsed, "clamped")
	assert.Equal(t, 100.0, r.Windows[2].PercentUsed, "clamped")

	// a field of another type loses its bucket, and it never reads as 0% used
	for _, b := range []string{
		`{"modelId":"gemini-a"}`, `{"modelId":"gemini-a","remainingFraction":null}`, `{"modelId":"gemini-a","remainingFraction":"plenty"}`,
		`{"modelId":"gemini-a","remainingFraction":{}}`, `{"modelId":"gemini-a","remainingFraction":true}`, `{"modelId":"gemini-a","remainingFraction":""}`,
		`{"modelId":7,"remainingFraction":0.5}`, `{"remainingFraction":0.5}`, `{"modelId":"","remainingFraction":0.5}`, `5`, `null`, `"x"`,
	} {
		r, err = run(`{"buckets":[` + b + `,{"modelId":"gemini-ok","remainingFraction":0.5}]}`)
		require.NoError(t, err, b)
		require.Len(t, r.Windows, 1, b)
		assert.Equal(t, "ok", r.Windows[0].Label, b)
	}
	r, err = run(`{"buckets":[{"modelId":"gemini-a","resetTime":42,"remainingFraction":0.5}]}`)
	require.NoError(t, err)
	require.Len(t, r.Windows, 1)
	assert.Zero(t, r.Windows[0].ResetsAt)

	for _, body := range []string{`{}`, `{"buckets":null}`, `{"buckets":[]}`, `[]`, "\n  {\"buckets\":[]}", "  []\n"} {
		r, err = run(body)
		require.NoError(t, err, body)
		assert.Equal(t, "ok", r.State, body)
		assert.Empty(t, r.Windows, body)
	}
	// buckets of another type is not "no buckets": the last reading must not be replaced by an empty one
	for _, body := range []string{`null`, `"x"`, `5`, `<html>`, `{"buckets":"x"}`, `{"buckets":{}}`, `{"buckets":5}`} {
		_, err = run(body)
		assert.Error(t, err, "%s: not an answer", body)
	}
}

// An expires_in that is there but is no length of time is not an answer: nothing is sent with that token and it is not kept.
func TestGeminiSwapWithNoSensibleLifetime(t *testing.T) {
	stale, acct := creds("acc", "ref", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`
	for _, v := range []string{`0`, `-5`, `"soon"`, `1e300`, `90000`, `{}`, `true`} {
		e := gemEnv(t, stale, acct, atPath("/token", 200, `{"access_token":"m","expires_in":`+v+`}`))
		_, err := e.round()
		require.Error(t, err, v)
		assert.Equal(t, []string{"/token"}, e.calls(), v)
		assert.Empty(t, e.g.minted.token, v)
	}
	for _, v := range []string{`null`, `3599`, `"3599"`} { // null: not said, like leaving it out
		e := gemEnv(t, stale, acct, atPath("/token", 200, `{"access_token":"m","expires_in":`+v+`}`))
		_, err := e.round()
		require.NoError(t, err, v)
		assert.Equal(t, "m", e.g.minted.token, v)
	}
}

// A file token with no date that can be read, and the account check on the two stale endings (#4077 R2).
func TestGeminiCredentialUndatedAndStale(t *testing.T) {
	ctx := context.Background()
	const acct = `{"active":"u@example.com"}`

	// no readable date: with a refresh token the daemon swaps instead of trusting the file's token; with none the server decides
	for name, date := range map[string]string{"none": "", "null": `,"expiry_date":null`, "a word": `,"expiry_date":"soon"`, "an object": `,"expiry_date":{}`} {
		e := gemEnv(t, `{"access_token":"acc","refresh_token":"ref"`+date+`}`, acct, nil)
		cred, err := e.g.Credential(ctx)
		require.NoError(t, err, name)
		assert.Equal(t, "ref", cred.Token, name)
		assert.Equal(t, fingerprint("ref"), cred.Fingerprint, name)
		assert.Equal(t, "1", cred.extra["refresh"], name)
		assert.Equal(t, 1, e.finds, name)

		e = gemEnv(t, `{"access_token":"acc"`+date+`}`, acct, nil)
		cred, err = e.g.Credential(ctx)
		require.NoError(t, err, name)
		assert.Equal(t, "acc", cred.Token, name)
		assert.Nil(t, cred.extra, name)
	}

	// the account changing while a stale login is read: neither ending says "stale" of an account it did not check
	swap := func(e *gem) {
		writeFile(t, filepath.Join(e.g.Home, ".gemini", "google_accounts.json"), `{"active":"other@example.com"}`)
	}
	e := gemEnv(t, creds("acc", "", time.Now().Add(-time.Hour)), acct, nil) // nothing to swap with
	looks := 0
	e.g.Now = func() time.Time {
		if looks++; looks == 2 { // the first look at the clock is before the account is first named
			swap(e)
		}
		return e.clk
	}
	_, err := e.g.Credential(ctx)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrExpired)

	e = gemEnv(t, creds("acc", "ref", time.Now().Add(-time.Hour)), acct, nil) // a refresh token, no client
	e.g.FindClient = func() (string, string, bool) { swap(e); return "", "", false }
	_, err = e.g.Credential(ctx)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrExpired)
}

// A token the daemon swapped for earlier is used while it lasts, and only for the refresh token it came from. Fetch is what puts one there.
func TestGeminiCredentialMinted(t *testing.T) {
	ctx := context.Background()
	e := gemEnv(t, creds("acc", "ref", time.Now().Add(-time.Hour)), `{"active":"u@example.com"}`, nil)
	e.g.minted.refresh, e.g.minted.token, e.g.minted.expires = "ref", "minted", e.clk.Add(2*time.Minute)
	cred, err := e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "minted", cred.Token)
	assert.Equal(t, fingerprint("minted"), cred.Fingerprint)
	assert.Nil(t, cred.extra)
	assert.Zero(t, e.finds)

	// under a minute left: swapped again
	e.g.minted.expires = e.clk.Add(30 * time.Second)
	cred, err = e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "ref", cred.Token)

	// another login's refresh token: the token swapped for the last one is dropped, not handed out
	e.g.minted.expires = e.clk.Add(time.Hour)
	writeFile(t, e.credPath, creds("acc", "ref-2", time.Now().Add(-time.Hour)))
	old := time.Now().Add(-time.Minute)
	require.NoError(t, os.Chtimes(e.credPath, old, old))
	cred, err = e.g.Credential(ctx)
	require.NoError(t, err)
	assert.Equal(t, "ref-2", cred.Token)
	assert.Empty(t, e.g.minted.token)
}
