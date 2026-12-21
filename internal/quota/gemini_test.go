package quota

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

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
