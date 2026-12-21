package quota

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/quota"
)

// geminiRig is the real Gemini source over a fake server and the module's fake clock.
type geminiRig struct {
	e     *env
	home  string
	url   string
	creds string
	mu    sync.Mutex
	paths []string
	reply func(path string, w http.ResponseWriter) bool // false: the default answer
}

func (r *geminiRig) count(path string) (n int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, p := range r.paths {
		if p == path {
			n++
		}
	}
	return n
}

func (r *geminiRig) source(t *testing.T, clk *time.Time, url string) *quota.Gemini {
	src := quota.NewGemini(r.home, "h")
	src.BaseURL, src.TokenURL = url, url+"/token"
	src.FindClient = func() (string, string, bool) { return "fake-id", "fake-secret", true }
	src.Now = func() time.Time { return *clk }
	return src
}

func (r *geminiRig) writeCreds(t *testing.T, refresh string) {
	// expired by the module's fake clock, so every first round swaps
	body := fmt.Sprintf(`{"access_token":"acc","refresh_token":%q,"expiry_date":%d}`, refresh, time.Unix(1_700_000_000, 0).Add(-time.Hour).UnixMilli())
	require.NoError(t, os.WriteFile(r.creds, []byte(body), 0o600))
	old := time.Now().Add(-time.Minute)
	require.NoError(t, os.Chtimes(r.creds, old, old))
}

func newGeminiRig(t *testing.T) *geminiRig {
	r := &geminiRig{home: t.TempDir()}
	r.creds = filepath.Join(r.home, ".gemini", "oauth_creds.json")
	require.NoError(t, os.MkdirAll(filepath.Dir(r.creds), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(r.home, ".gemini", "google_accounts.json"), []byte(`{"active":"g@example.com"}`), 0o600))
	r.writeCreds(t, "ref-1")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		r.paths = append(r.paths, req.URL.Path)
		reply := r.reply
		r.mu.Unlock()
		if reply != nil && reply(req.URL.Path, w) {
			return
		}
		switch req.URL.Path {
		case "/token":
			fmt.Fprint(w, `{"access_token":"minted","expires_in":3600}`)
		case "/v1internal:loadCodeAssist":
			fmt.Fprint(w, `{"cloudaicompanionProject":"p"}`)
		default:
			fmt.Fprint(w, `{"buckets":[{"modelId":"gemini-2.5-pro","remainingFraction":0.5}]}`)
		}
	}))
	t.Cleanup(srv.Close)
	r.url = srv.URL
	clk := time.Unix(1_700_000_000, 0)
	src := r.source(t, &clk, srv.URL)
	r.e = newEnvAt(t, r.home, t.TempDir(), src)
	src.Now = func() time.Time { return *r.e.clk }
	return r
}

func (r *geminiRig) look(t *testing.T) {
	r.e.hit(t, "refresh=1")
	r.e.round()
}

func (r *geminiRig) set(f func(path string, w http.ResponseWriter) bool) {
	r.mu.Lock()
	r.reply = f
	r.mu.Unlock()
}

func status(path string, code int, header string) func(string, http.ResponseWriter) bool {
	return func(p string, w http.ResponseWriter) bool {
		if p != path {
			return false
		}
		if header != "" {
			w.Header().Set("Retry-After", header)
		}
		w.WriteHeader(code)
		return true
	}
}

func (r *geminiRig) state() string {
	return r.e.stored("gemini", quota.AccountKey("gemini", "g@example.com")).State
}

func TestGeminiSwappedTokenThatIsRefusedWaitsForItsExpiryThenTriesANewOne(t *testing.T) {
	r := newGeminiRig(t)
	r.set(status("/v1internal:loadCodeAssist", 401, ""))
	r.look(t)
	require.Equal(t, 1, r.count("/token"))
	require.Equal(t, 1, r.count("/v1internal:loadCodeAssist"))
	assert.Equal(t, "login_expired", r.state())

	for i := 0; i < 55; i++ { // nearly an hour of refresh=1 hammering: the swapped token is not sent again, nor is another swap made
		r.e.advance(time.Minute)
		r.look(t)
	}
	assert.Equal(t, 1, r.count("/v1internal:loadCodeAssist"))
	assert.Equal(t, 1, r.count("/token"))
	assert.Equal(t, "login_expired", r.state())

	r.set(nil)
	r.e.advance(6 * time.Minute) // past the swapped token's hour less the minute kept in hand
	r.look(t)
	assert.Equal(t, 2, r.count("/token"), "a new one is asked for once")
	assert.Equal(t, 2, r.count("/v1internal:loadCodeAssist"))
	assert.Equal(t, "ok", r.state())
}

func TestGeminiRevokedLoginIsAskedAgainOnlyWhenTheFileChanges(t *testing.T) {
	r := newGeminiRig(t)
	r.set(func(p string, w http.ResponseWriter) bool {
		if p != "/token" {
			return false
		}
		w.WriteHeader(400)
		fmt.Fprint(w, `{"error":"invalid_grant"}`)
		return true
	})
	r.look(t)
	assert.Equal(t, "login_expired", r.state())
	for i := 0; i < 30; i++ {
		r.e.advance(10 * time.Minute)
		r.look(t)
	}
	assert.Equal(t, 1, r.count("/token"), "the refused refresh token is not sent again")
	assert.Equal(t, 0, r.count("/v1internal:loadCodeAssist"))

	r.set(nil)
	r.writeCreds(t, "ref-2")
	r.e.advance(10 * time.Minute)
	r.look(t)
	assert.Equal(t, 2, r.count("/token"))
	assert.Equal(t, "ok", r.state())
}

func TestGeminiRateLimitAtTheSecondStepHoldsOffRefreshAndRestart(t *testing.T) {
	r := newGeminiRig(t)
	r.set(status("/v1internal:loadCodeAssist", 429, "0"))
	r.look(t)
	assert.Equal(t, "rate_limited", r.state())
	require.Equal(t, 1, r.count("/v1internal:loadCodeAssist"))
	r.e.advance(time.Minute)
	r.look(t)
	assert.Equal(t, 1, r.count("/v1internal:loadCodeAssist"), "refresh=1 does not cross the hold-off")
	assert.Equal(t, 1, r.count("/token"), "and the swapped token is kept, not swapped again")

	require.NoError(t, r.e.m.Stop(context.Background()))
	require.NoError(t, r.e.m.Close())
	clk := r.e.clk.Add(-48 * time.Hour) // the clock was set while the daemon was down
	src := r.source(t, &clk, r.url)
	m := New(r.home, src)
	m.now = func() time.Time { return clk }
	src.Now = m.now
	require.NoError(t, m.Init(r.e.c))
	t.Cleanup(func() { m.Stop(context.Background()); m.Close() })
	r.set(nil)
	e2 := &env{m: m, c: r.e.c, home: r.home, dir: r.e.dir, clk: &clk}
	e2.hit(t, "refresh=1")
	e2.round()
	assert.Equal(t, 1, r.count("/v1internal:loadCodeAssist"), "a restart does not lift the five minutes")
	e2.advance(4*time.Minute + 59*time.Second)
	e2.hit(t, "refresh=1")
	e2.round()
	assert.Equal(t, 1, r.count("/v1internal:loadCodeAssist"))
	e2.advance(time.Second)
	e2.hit(t, "refresh=1")
	e2.round()
	assert.Equal(t, 2, r.count("/v1internal:loadCodeAssist"))
}
