package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/quota"
)

const (
	uuidA = "00000000-0000-4000-8000-00000000000a"
	uuidB = "00000000-0000-4000-8000-00000000000b"
)

type env struct {
	m    *Module
	c    *core.Core
	home string
	dir  string // data dir
	clk  *time.Time
}

func login(t *testing.T, home, uuid string) {
	t.Helper()
	body := `{"oauthAccount":{"accountUuid":"` + uuid + `","organizationUuid":"00000000-0000-4000-8000-0000000000c0","emailAddress":"user@example.com"}}`
	require.NoError(t, os.WriteFile(filepath.Join(home, ".claude.json"), []byte(body), 0o600))
}

// newEnvAt builds the module over the given directories; without sources it polls the Claude login of home (no keychain).
func newEnvAt(t *testing.T, home, dir string, sources ...quota.Source) *env {
	t.Helper()
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: dir, Token: "t"}})
	if len(sources) == 0 {
		sources = []quota.Source{quota.NewClaude(home, filepath.Join(home, ".claude"), "", nil)}
	}
	m := New(home, sources...)
	clk := time.Unix(1_700_000_000, 0)
	m.now = func() time.Time { return clk }
	require.NoError(t, m.Init(c))
	t.Cleanup(func() { m.Stop(context.Background()); m.Close() })
	return &env{m: m, c: c, home: home, dir: dir, clk: &clk}
}

func newEnv(t *testing.T) *env {
	home := t.TempDir()
	login(t, home, uuidA)
	return newEnvAt(t, home, t.TempDir())
}

func (e *env) post(session string, five, seven float64) {
	e.postAt(e.home, session, five, seven)
}

func (e *env) postAt(configDir, session string, five, seven float64) {
	e.m.observe(statusline(configDir, session, five, seven))
	e.m.drain()
}

func statusline(configDir, session string, five, seven float64) json.RawMessage {
	reset5, reset7 := time.Unix(1_700_000_000, 0).Add(3*time.Hour).Unix(), time.Unix(1_700_000_000, 0).Add(96*time.Hour).Unix()
	return json.RawMessage(fmt.Sprintf(`{"session_id":%q,"transcript_path":%q,"rate_limits":{"five_hour":{"used_percentage":%v,"resets_at":%d},"seven_day":{"used_percentage":%v,"resets_at":%d}}}`,
		session, filepath.Join(configDir, ".claude", "projects", "-x", "t.jsonl"), five, reset5, seven, reset7))
}

func (e *env) get(t *testing.T) []quota.Reading {
	t.Helper()
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/quota", nil))
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	var out struct {
		Readings []quota.Reading `json:"readings"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.NotNil(t, out.Readings, "an empty list, not null")
	return out.Readings
}

func pct(r quota.Reading, kind string) float64 {
	for _, w := range r.Windows {
		if w.Kind == kind {
			return w.PercentUsed
		}
	}
	return -1
}

func TestGetEmptyIsAnEmptyList(t *testing.T) {
	assert.Empty(t, newEnv(t).get(t))
}

func TestStatuslineReachesGetAndSurvivesReopen(t *testing.T) {
	e := newEnv(t)
	e.post("s1", 12, 34)
	got := e.get(t)
	require.Len(t, got, 1)
	assert.Equal(t, "claude", got[0].Provider)
	assert.Equal(t, "user@example.com", got[0].Label)
	assert.Equal(t, 12.0, pct(got[0], "5h"))

	require.NoError(t, e.m.Stop(context.Background()))
	require.NoError(t, e.m.Close())
	again := newEnvAt(t, e.home, e.dir)
	assert.Equal(t, got, again.get(t))
	for _, f := range []string{"quota.db", "quota.db-wal", "quota.db-shm"} {
		if fi, err := os.Stat(filepath.Join(e.dir, f)); err == nil {
			assert.Equal(t, os.FileMode(0o600), fi.Mode().Perm(), f)
		}
	}
}

func TestTwoSessionsInterleaved(t *testing.T) {
	e := newEnv(t)
	e.post("s1", 10, 20)
	e.post("s2", 12, 20)
	e.post("s1", 10, 20) // a redraw of the older value
	e.post("s2", 11, 20)
	assert.Equal(t, 12.0, pct(e.get(t)[0], "5h"), "a lower number of the same window does not step back")
	e.post("s1", 15, 20)
	assert.Equal(t, 15.0, pct(e.get(t)[0], "5h"))
}

func TestAccountSwitchedUnderASession(t *testing.T) {
	e := newEnv(t)
	e.post("old", 10, 20)
	login(t, e.home, uuidB)
	e.post("old", 10, 20) // the same values again
	e.post("old", 90, 90) // new values
	assert.Empty(t, e.get(t), "nothing was written to the new account")
	e.post("fresh", 5, 6)
	got := e.get(t)
	require.Len(t, got, 1)
	assert.Equal(t, 5.0, pct(got[0], "5h"))

	login(t, e.home, uuidA)
	assert.Equal(t, 10.0, pct(e.get(t)[0], "5h"), "the first account's reading is untouched")

	// the record of which account a session belongs to survives a restart
	require.NoError(t, e.m.Stop(context.Background()))
	require.NoError(t, e.m.Close())
	login(t, e.home, uuidB)
	again := newEnvAt(t, e.home, e.dir)
	again.post("old", 77, 77)
	assert.Equal(t, 5.0, pct(again.get(t)[0], "5h"))
}

func TestUnknownConfigDirIsIgnored(t *testing.T) {
	e := newEnv(t)
	e.postAt(t.TempDir(), "s1", 10, 20)
	assert.Empty(t, e.get(t))
	e.m.observe(json.RawMessage(`{"session_id":"s1","transcript_path":"/etc/projects/x","rate_limits":{"five_hour":{"used_percentage":1,"resets_at":2}}}`))
	e.m.drain()
	assert.Empty(t, e.get(t))
}

func TestChangedEventOnlyForVisibleChanges(t *testing.T) {
	e := newEnv(t)
	sub := e.c.Events.AddTestSubscriber()
	defer e.c.Events.RemoveTestSubscriber(sub)
	count := func() (n int) {
		for {
			select {
			case msg := <-sub.SendCh():
				var ev struct{ Type, Value string }
				require.NoError(t, json.Unmarshal(msg, &ev))
				assert.Equal(t, "quota.changed", ev.Type)
				assert.Equal(t, "{}", ev.Value, "a notice only: no account id, no email")
				n++
			default:
				return n
			}
		}
	}
	e.post("s1", 10, 20)
	assert.Equal(t, 1, count())
	e.post("s2", 10, 20) // same numbers from another session: only the time moves
	assert.Equal(t, 0, count())
	e.post("s2", 11, 20)
	assert.Equal(t, 1, count())
}

func TestAtOnlyWritesAreThrottled(t *testing.T) {
	e := newEnv(t)
	e.post("s1", 10, 20)
	stored := func() int64 {
		rs, err := e.m.store.Readings()
		require.NoError(t, err)
		return rs[0].At
	}
	first := stored()
	*e.clk = e.clk.Add(time.Minute)
	e.post("s2", 10, 20)
	assert.Equal(t, first, stored(), "within five minutes nothing is written")
	*e.clk = e.clk.Add(5 * time.Minute)
	e.post("s3", 10, 20)
	assert.Greater(t, stored(), first)
}

func TestBadStoredRowIsSkipped(t *testing.T) {
	e := newEnv(t)
	e.post("s1", 10, 20)
	_, err := e.m.store.db.Exec(`INSERT INTO readings VALUES ('claude','zzz','{not json',1)`)
	require.NoError(t, err)
	require.NoError(t, e.m.Stop(context.Background()))
	require.NoError(t, e.m.Close())
	assert.Len(t, newEnvAt(t, e.home, e.dir).get(t), 1)
}

func TestConcurrentObserveAndGet(t *testing.T) {
	e := newEnv(t)
	require.NoError(t, e.m.Start(context.Background()))
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for j := 0; j < 30; j++ {
				e.m.ObserveStatusline(statusline(e.home, fmt.Sprintf("s%d", i), float64(j), 5))
			}
		}()
		go func() {
			defer wg.Done()
			for j := 0; j < 30; j++ {
				e.get(t)
			}
		}()
	}
	wg.Wait()
	require.NoError(t, e.m.Stop(context.Background()))
	e.m.ObserveStatusline(json.RawMessage(`{}`)) // after Stop: ignored, no panic
}

func TestSessionMemoryIsBounded(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < maxSessions+20; i++ {
		e.post(fmt.Sprintf("s%d", i), 1, 1)
	}
	assert.LessOrEqual(t, len(e.m.last), maxSessions)
}

func TestOffWhenTheStoreCannotOpen(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "quota.db"), 0o700)) // a directory where the file should be
	e := newEnvAt(t, t.TempDir(), dir)
	assert.Equal(t, false, e.m.Status()["ready"])
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/quota", nil))
	assert.Equal(t, 404, rec.Code)
	_, registered := e.c.Registry.Get(quota.StatuslineKey)
	assert.False(t, registered)
}

// A session that sat idle past the reset still redraws the numbers of the window that is over.
func TestWindowPastItsResetIsIgnored(t *testing.T) {
	e := newEnv(t)
	*e.clk = e.clk.Add(4 * time.Hour) // past the 5h reset of post, before the 7d one
	e.post("s1", 88, 30)
	r := e.get(t)
	require.Len(t, r, 1)
	assert.Equal(t, -1.0, pct(r[0], "5h"))
	assert.Equal(t, 30.0, pct(r[0], "7d"))
}

func TestFailedWriteIsTriedAgainByTheWorker(t *testing.T) {
	e := newEnv(t)
	e.m.retryEvery = 10 * time.Millisecond
	require.NoError(t, e.m.Start(context.Background()))
	_, err := e.m.store.db.Exec(`ALTER TABLE readings RENAME TO away`)
	require.NoError(t, err)
	e.m.ObserveStatusline(statusline(e.home, "s1", 10, 20))
	require.Eventually(t, func() bool { return len(e.get(t)) == 1 }, 2*time.Second, 5*time.Millisecond)
	_, err = e.m.store.db.Exec(`ALTER TABLE away RENAME TO readings`)
	require.NoError(t, err)
	assert.Eventually(t, func() bool { rs, err := e.m.store.Readings(); return err == nil && len(rs) == 1 }, 2*time.Second, 5*time.Millisecond)
}

// The proxy waits two seconds for the daemon, a locked database is waited for up to five: the post must not be the one waiting.
func TestObserveDoesNotWaitForTheDatabase(t *testing.T) {
	e := newEnv(t)
	require.NoError(t, e.m.Start(context.Background()))
	conn, err := e.m.store.db.Conn(context.Background())
	require.NoError(t, err)
	defer conn.Close()
	_, err = conn.ExecContext(context.Background(), `BEGIN IMMEDIATE`)
	require.NoError(t, err)
	start := time.Now()
	for i := 0; i < 3*queueLen; i++ { // more than the queue holds: dropped, not waited for
		e.m.ObserveStatusline(statusline(e.home, "s1", float64(i%90), 20))
	}
	assert.Less(t, time.Since(start), time.Second)
	_, err = conn.ExecContext(context.Background(), `ROLLBACK`)
	require.NoError(t, err)
	assert.Eventually(t, func() bool { return len(e.get(t)) == 1 }, 5*time.Second, 5*time.Millisecond)
}

func TestStopTakesWhatIsQueued(t *testing.T) {
	e := newEnv(t)
	e.m.ObserveStatusline(statusline(e.home, "s1", 10, 20)) // no worker yet
	require.NoError(t, e.m.Stop(context.Background()))
	rs, err := e.m.store.Readings()
	require.NoError(t, err)
	assert.Len(t, rs, 1)
}

func TestOverlongSessionIDIsIgnored(t *testing.T) {
	e := newEnv(t)
	e.post(strings.Repeat("x", maxSessionID+1), 10, 20)
	assert.Empty(t, e.get(t))
}

func TestStatuslineOfAnAddedAccountDirIsTaken(t *testing.T) {
	e := newEnv(t)
	parent := t.TempDir()
	dir := filepath.Join(parent, ".claude") // statusline() puts ".claude" under the directory it is given
	require.NoError(t, os.MkdirAll(dir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, ".claude.json"),
		[]byte(`{"oauthAccount":{"accountUuid":"`+uuidB+`","organizationUuid":"00000000-0000-4000-8000-0000000000c0","emailAddress":"b@example.com"}}`), 0o600))
	id, err := quota.ClaudeIdentity(e.home, dir, "")
	require.NoError(t, err)

	e.postAt(parent, "s-other", 40, 50)
	assert.Empty(t, e.stored("claude", id.AccountID).Windows, "a directory nobody added is not taken")

	e.m.WithAccounts(func() []quota.Source { return []quota.Source{quota.NewClaude(e.home, dir, "", nil)} }, nil)
	e.postAt(parent, "s-other", 41, 51)
	assert.Equal(t, 41.0, pct(e.stored("claude", id.AccountID), "5h"))
	assert.Equal(t, "b@example.com", e.stored("claude", id.AccountID).Label)
}

// Plans is the reading's own data: it must not ask the accounts module, which asks it in turn for the same thing.
type tripwireAccounts struct{ t *testing.T }

func (w tripwireAccounts) Dirs(string) []string {
	w.t.Error("Plans called the accounts module")
	return nil
}
func (w tripwireAccounts) List() ([]accounts.Account, error) {
	w.t.Error("Plans called the accounts module")
	return nil, nil
}

func TestPlansListsTheNonEmptyPlansAndCallsNobody(t *testing.T) {
	e := newEnv(t)
	e.c.Registry.Register(accounts.EnvKey, tripwireAccounts{t})
	svc, ok := e.c.Registry.Get(quota.PlansKey)
	require.True(t, ok)
	e.m.mu.Lock()
	e.m.readings["claude/A"] = quota.Reading{Provider: "claude", AccountID: "A", Plan: "max_5x"}
	e.m.readings["codex/B"] = quota.Reading{Provider: "codex", AccountID: "B"}
	e.m.mu.Unlock()
	assert.Equal(t, map[string]string{"A": "max_5x"}, svc.(interface{ Plans() map[string]string }).Plans())
}
