package quota

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/quota"
)

type fakeSource struct {
	prov, key           string // key defaults to prov
	mu                  sync.Mutex
	id                  quota.Identity
	token               string
	accountErr, credErr error
	onFetch             func(ctx context.Context, c quota.Cred) (quota.Reading, error)
	beforeCred          func()
	fetches, creds      atomic.Int32
	inflight, maxFlight atomic.Int32
}

func newFake(prov, account, token string) *fakeSource {
	return &fakeSource{prov: prov, id: quota.Identity{AccountID: account, Label: account + "@example.com"}, token: token}
}

func (f *fakeSource) Provider() string { return f.prov }
func (f *fakeSource) Key() string {
	if f.key != "" {
		return f.key
	}
	return f.prov
}
func (f *fakeSource) Account() (quota.Identity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.id, f.accountErr
}
func (f *fakeSource) set(fn func()) { f.mu.Lock(); fn(); f.mu.Unlock() }
func (f *fakeSource) Credential(context.Context) (quota.Cred, error) {
	f.creds.Add(1)
	if f.beforeCred != nil {
		f.beforeCred()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.credErr != nil {
		if errors.Is(f.credErr, quota.ErrExpired) {
			return quota.Cred{Fingerprint: f.token}, f.credErr
		}
		return quota.Cred{}, f.credErr
	}
	return quota.Cred{Token: f.token, Fingerprint: f.token, Identity: f.id}, nil
}
func (f *fakeSource) Fetch(ctx context.Context, c quota.Cred) (quota.Reading, error) {
	f.fetches.Add(1)
	n := f.inflight.Add(1)
	defer f.inflight.Add(-1)
	for {
		old := f.maxFlight.Load()
		if n <= old || f.maxFlight.CompareAndSwap(old, n) {
			break
		}
	}
	if f.onFetch != nil {
		return f.onFetch(ctx, c)
	}
	return okReading(10), nil
}

func okReading(pct float64) quota.Reading {
	return quota.Reading{State: "ok", Plan: "max", Windows: []quota.Window{{Kind: "5h", Minutes: 300, PercentUsed: pct}}}
}

func failing(status int, retryAfter time.Duration, has bool) func(context.Context, quota.Cred) (quota.Reading, error) {
	return func(context.Context, quota.Cred) (quota.Reading, error) {
		return quota.Reading{}, &quota.HTTPError{Status: status, RetryAfter: retryAfter, HasRetryAfter: has}
	}
}

func pollEnv(t *testing.T, srcs ...quota.Source) *env {
	return newEnvAt(t, t.TempDir(), t.TempDir(), srcs...)
}

// round is one look of the poller, then the worker's write.
func (e *env) round() {
	e.m.pollRound(context.Background())
	e.m.drain()
}

// hit is a GET /api/quota (it makes someone watch); query is e.g. "refresh=1".
func (e *env) hit(t *testing.T, query string) []quota.Reading {
	t.Helper()
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/quota?"+query, nil))
	require.Equal(t, 200, rec.Code)
	var out struct{ Readings []quota.Reading }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Readings
}

func (e *env) advance(d time.Duration) { *e.clk = e.clk.Add(d) }

func (e *env) stored(prov, account string) quota.Reading {
	e.m.mu.Lock()
	defer e.m.mu.Unlock()
	return e.m.readings[prov+"/"+account]
}

func TestPollsEveryQuarterHourWhileWatched(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	f.onFetch = func(context.Context, quota.Cred) (quota.Reading, error) { // the start is on disk before the request goes out
		slots, err := e.m.store.Slots()
		require.NoError(t, err)
		assert.Equal(t, e.clk.UnixMilli(), slots[slotKey{"claude", "A"}].lastStart.UnixMilli())
		return okReading(10), nil
	}
	for i := 0; i < 120; i++ { // one hour in 30 second steps
		e.hit(t, "")
		e.round()
		e.advance(30 * time.Second)
	}
	assert.EqualValues(t, 4, f.fetches.Load())
	assert.Equal(t, 10.0, pct(e.stored("claude", "A"), "5h"))
}

func TestRefreshHammeringIsCappedAtTwelvePerHour(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	for i := 0; i < 120; i++ {
		e.hit(t, "refresh=1")
		e.round()
		e.advance(30 * time.Second)
	}
	assert.EqualValues(t, 12, f.fetches.Load())
}

func TestNobodyWatchingMeansNoRequestAndNoLogin(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	for i := 0; i < 10; i++ {
		e.round()
		e.advance(time.Hour)
	}
	assert.Zero(t, f.fetches.Load())
	assert.Zero(t, f.creds.Load())
	e.hit(t, "")
	e.advance(watchFor + time.Minute)
	e.round()
	assert.Zero(t, f.creds.Load(), "a GET is remembered for 15 minutes only")
	sub := e.c.Events.AddTestSubscriber() // a phone, or an app nobody looks at
	defer e.c.Events.RemoveTestSubscriber(sub)
	e.round()
	assert.Zero(t, f.creds.Load(), "listening to the host's events is not looking at the quota")
}

func TestScheduleThatWasNotWrittenIsWrittenLater(t *testing.T) {
	for _, stop := range []bool{false, true} { // by the next round, or by Stop
		home, dir := t.TempDir(), t.TempDir()
		f := newFake("claude", "A", "tok")
		e := newEnvAt(t, home, dir, f)
		f.onFetch = func(context.Context, quota.Cred) (quota.Reading, error) { // the write after the request fails
			_, err := e.m.store.db.Exec(`ALTER TABLE schedule RENAME TO away`)
			require.NoError(t, err)
			return quota.Reading{}, &quota.HTTPError{Status: 401}
		}
		e.hit(t, "")
		e.round()
		_, err := e.m.store.db.Exec(`ALTER TABLE away RENAME TO schedule`)
		require.NoError(t, err)
		if !stop {
			e.advance(time.Hour) // nobody watches any more
			e.round()
			slots, err := e.m.store.Slots()
			require.NoError(t, err)
			assert.Equal(t, "tok", slots[slotKey{"claude", "A"}].rejected)
		}
		require.NoError(t, e.m.Stop(context.Background()))
		require.NoError(t, e.m.Close())

		e2 := newEnvAt(t, home, dir, f)
		e2.advance(time.Hour)
		e2.hit(t, "")
		e2.round()
		assert.EqualValues(t, 1, f.fetches.Load(), "the refused token is remembered")
	}
}

func TestRestartDoesNotTrustTheClock(t *testing.T) {
	for _, jump := range []time.Duration{10 * time.Minute, -48 * time.Hour} { // the clock was set while the daemon was down
		home, dir := t.TempDir(), t.TempDir()
		f := newFake("claude", "A", "tok")
		e := newEnvAt(t, home, dir, f)
		e.hit(t, "")
		e.round()
		require.EqualValues(t, 1, f.fetches.Load())
		require.NoError(t, e.m.Stop(context.Background()))
		require.NoError(t, e.m.Close())

		clk := e.clk.Add(jump)
		m := New(home, f)
		m.now = func() time.Time { return clk }
		require.NoError(t, m.Init(e.c))
		e2 := &env{m: m, c: e.c, home: home, dir: dir, clk: &clk}
		t.Cleanup(func() { m.Stop(context.Background()); m.Close() })
		e2.hit(t, "refresh=1")
		e2.round()
		assert.EqualValues(t, 1, f.fetches.Load(), "%v: five real minutes, whatever the clock says", jump)
		e2.advance(askEvery)
		e2.hit(t, "")
		e2.round()
		assert.EqualValues(t, 2, f.fetches.Load(), "%v: and never stuck", jump)
	}
}

func TestRateLimitHoldsOffRefresh(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(429, 10*time.Minute, true)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	for _, d := range []time.Duration{time.Minute, 5 * time.Minute, 3 * time.Minute} { // 1, 6 and 9 minutes in
		e.advance(d)
		e.hit(t, "refresh=1")
		e.round()
	}
	assert.EqualValues(t, 1, f.fetches.Load())
	assert.Equal(t, "rate_limited", e.stored("claude", "A").State)
	e.advance(2 * time.Minute)
	e.round()
	assert.EqualValues(t, 2, f.fetches.Load())
}

func TestRetryAfterZeroStillWaitsFiveMinutes(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(429, 0, true)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	e.advance(4*time.Minute + 59*time.Second)
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
	e.advance(time.Second)
	e.round()
	assert.EqualValues(t, 2, f.fetches.Load())
}

func TestRateLimitWithoutHeaderDoubles(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(429, 0, false)
	e := pollEnv(t, f)
	e.hit(t, "")
	var gaps []time.Duration
	for len(gaps) < 6 {
		before := f.fetches.Load()
		start := *e.clk
		e.round()
		if f.fetches.Load() > before {
			e.m.mu.Lock()
			gaps = append(gaps, e.m.slots[slotKey{"claude", "A"}].nextAt.Sub(start))
			e.m.mu.Unlock()
		}
		e.advance(time.Minute)
		e.hit(t, "")
	}
	assert.Equal(t, []time.Duration{15 * time.Minute, 30 * time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 4 * time.Hour}, gaps)
}

func TestErrorsBackOffToOneHour(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = func(context.Context, quota.Cred) (quota.Reading, error) {
		return quota.Reading{}, fmt.Errorf("timeout")
	}
	e := pollEnv(t, f)
	e.hit(t, "")
	for i := 0; i < 5; i++ {
		e.round()
		e.m.mu.Lock()
		next := e.m.slots[slotKey{"claude", "A"}].nextAt
		e.m.mu.Unlock()
		e.advance(next.Sub(*e.clk))
		e.hit(t, "")
	}
	e.m.mu.Lock()
	assert.Equal(t, time.Hour, e.m.slots[slotKey{"claude", "A"}].backoff)
	e.m.mu.Unlock()
	assert.Equal(t, "error", e.stored("claude", "A").State)
}

func TestRefusedTokenIsNotSentAgainButANewOneIs(t *testing.T) {
	f := newFake("claude", "A", "old")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round() // a good reading first
	f.onFetch = failing(401, 0, false)
	e.advance(15 * time.Minute)
	e.hit(t, "")
	e.round()
	require.EqualValues(t, 2, f.fetches.Load())
	r := e.stored("claude", "A")
	assert.Equal(t, "login_expired", r.State)
	assert.Equal(t, 10.0, pct(r, "5h"), "the old window stays")
	assert.NotEmpty(t, e.hit(t, ""))
	for i := 0; i < 120; i++ {
		e.advance(30 * time.Second)
		e.hit(t, "refresh=1")
		e.round()
	}
	assert.EqualValues(t, 2, f.fetches.Load(), "the refused token goes out once")
	f.set(func() { f.token = "new" })
	f.onFetch = nil
	e.hit(t, "refresh=1")
	e.round()
	assert.EqualValues(t, 3, f.fetches.Load())
	assert.Equal(t, "ok", e.stored("claude", "A").State)
}

func TestNewTokenAfterARefusalStillWaitsFiveMinutes(t *testing.T) {
	f := newFake("claude", "A", "old")
	f.onFetch = failing(401, 0, false)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	f.set(func() { f.token = "new" })
	f.onFetch = nil
	e.advance(time.Minute)
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
	e.advance(4 * time.Minute)
	e.round()
	assert.EqualValues(t, 2, f.fetches.Load())
}

func TestLoginStatesFromTheCredential(t *testing.T) {
	f := newFake("codex", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	for _, c := range []struct {
		err   error
		state string
	}{{quota.ErrExpired, "login_stale"}, {quota.ErrAPIKey, "api_key"}} {
		f.set(func() { f.credErr = c.err })
		e.round()
		assert.Equal(t, c.state, e.stored("codex", "A").State)
		e.advance(minGap)
	}
	f.set(func() { f.credErr = quota.ErrNoLogin })
	e.round()
	e.advance(minGap)
	e.hit(t, "")
	assert.Zero(t, f.fetches.Load())
	f.set(func() { f.credErr = nil })
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
	assert.Equal(t, "ok", e.stored("codex", "A").State)
}

// The stored expiry has passed and nobody asked the server: the login is waiting for its CLI, not refused.
func TestStaleLoginKeepsTheWindowsAndRecovers(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	f.set(func() { f.credErr = quota.ErrExpired })
	e.advance(15 * time.Minute)
	e.hit(t, "")
	e.round()
	r := e.stored("claude", "A")
	assert.Equal(t, "login_stale", r.State)
	assert.Equal(t, 10.0, pct(r, "5h"))
	assert.EqualValues(t, 1, f.fetches.Load(), "an expired token is not sent")

	f.set(func() { f.credErr, f.token = nil, "renewed" })
	e.advance(minGap)
	e.hit(t, "")
	e.round()
	assert.Equal(t, "ok", e.stored("claude", "A").State)
}

// A refused token whose stored expiry then passes too is still refused: waiting for the CLI would hide it.
func TestRefusedLoginDoesNotTurnStale(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(401, 0, false)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	require.Equal(t, "login_expired", e.stored("claude", "A").State)
	f.set(func() { f.credErr = quota.ErrExpired })
	e.advance(minGap)
	e.hit(t, "")
	e.round()
	assert.Equal(t, "login_expired", e.stored("claude", "A").State)

	f.set(func() { f.token = "newer" }) // renewed since, and expired before anyone looked: nobody has refused this one
	e.advance(minGap)
	e.hit(t, "")
	e.round()
	assert.Equal(t, "login_stale", e.stored("claude", "A").State)
	assert.EqualValues(t, 1, f.fetches.Load())
}

// A login that cannot be read is said, in the reading and once in the log; the numbers and their time stay.
func TestUnreadableLoginIsSaid(t *testing.T) {
	var logs syncBuf
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	at := e.stored("claude", "A").At
	assert.NotContains(t, logs.String(), "[quota]", "nothing to say while it works")

	f.set(func() { f.credErr = errors.New("quota: cannot read the keychain, exit status 36") })
	for i := 0; i < 5; i++ {
		e.advance(askEvery)
		e.hit(t, "")
		e.round()
	}
	r := e.stored("claude", "A")
	assert.Equal(t, "login_unreadable", r.State)
	assert.Equal(t, 10.0, pct(r, "5h"))
	assert.Equal(t, at, r.At)
	const line = "[quota] claude: login_unreadable (cannot read the keychain, exit status 36)"
	assert.Equal(t, 1, strings.Count(logs.String(), line), "once, not every round")

	f.set(func() { f.credErr = nil })
	e.advance(minGap)
	e.round()
	assert.Equal(t, "ok", e.stored("claude", "A").State)
	assert.Equal(t, 1, strings.Count(logs.String(), "[quota] claude: ok again"))
}

// The account file: one bad look may be a file being rewritten, two in a row are said; a file that is whole again is asked about at
// once, five minutes after the last request at the earliest.
func TestUnreadableAccountFileIsSaid(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	broken := func() { f.accountErr = errors.New("quota: cannot parse the claude account file") }
	look := func() string {
		e.advance(pollEvery)
		e.round()
		got := e.hit(t, "")
		require.Len(t, got, 1)
		assert.Equal(t, 10.0, pct(got[0], "5h"))
		return got[0].State
	}
	f.set(broken)
	assert.Equal(t, "ok", look(), "one bad look")
	f.set(func() { f.accountErr = nil })
	assert.Equal(t, "ok", look())
	f.set(broken)
	assert.Equal(t, "ok", look(), "the count starts over")
	e.round()
	assert.Equal(t, "ok", e.stored("claude", "A").State, "a GET wakes the poller: two looks in one moment are one")
	assert.Equal(t, "login_unreadable", look())
	slots, err := e.m.store.Slots()
	require.NoError(t, err)
	assert.False(t, slots[slotKey{"claude", "A"}].nextAt.After(*e.clk), "a restart keeps that the next request is due")
	f.set(func() { f.accountErr = nil })
	assert.Equal(t, "login_unreadable", look())
	assert.EqualValues(t, 1, f.fetches.Load(), "not before the five minutes are over")
	e.advance(minGap)
	assert.Equal(t, "ok", look())
	assert.EqualValues(t, 2, f.fetches.Load())
}

func TestUnreadableAccountFileKeepsTheHoldOff(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(429, time.Hour, true)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	f.set(func() { f.accountErr = errors.New("quota: cannot parse the claude account file") })
	for i := 0; i < 3; i++ {
		e.advance(pollEvery)
		e.round()
	}
	f.set(func() { f.accountErr = nil })
	e.advance(minGap)
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
}

// The cure for exit status 36 is another start of the daemon: the log of the new one says that it worked.
func TestRecoveryAcrossARestartIsLogged(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	f := newFake("claude", "A", "tok")
	e := newEnvAt(t, home, dir, f)
	e.hit(t, "")
	e.round()
	f.set(func() { f.credErr = errors.New("quota: cannot read the keychain, exit status 36") })
	e.advance(askEvery)
	e.hit(t, "")
	e.round()
	require.NoError(t, e.m.Stop(context.Background()))
	require.NoError(t, e.m.Close())

	var logs syncBuf
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	f.set(func() { f.credErr = nil })
	e2 := newEnvAt(t, home, dir, f)
	e2.advance(askEvery)
	e2.hit(t, "")
	e2.round()
	assert.Equal(t, "ok", e2.stored("claude", "A").State)
	assert.Equal(t, 1, strings.Count(logs.String(), "[quota] claude: ok again"))
}

func TestMissingTokenMarksAReadingButMakesNone(t *testing.T) {
	f := newFake("claude", "A", "tok")
	f.credErr = quota.ErrNoLogin
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	assert.Empty(t, e.hit(t, ""), "nobody logged in: no reading made up")
	f.set(func() { f.credErr = nil })
	e.advance(minGap)
	e.round()
	f.set(func() { f.credErr = quota.ErrNoLogin })
	e.advance(askEvery)
	e.hit(t, "")
	e.round()
	assert.Equal(t, "login_unreadable", e.stored("claude", "A").State)
}

func TestStopWhileTheLoginIsReadMarksNothing(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	ctx, cancel := context.WithCancel(context.Background())
	f.beforeCred = cancel
	f.set(func() { f.credErr = errors.New("quota: cannot read the keychain") })
	e.advance(askEvery)
	e.hit(t, "")
	e.m.pollRound(ctx)
	e.m.drain()
	assert.Equal(t, "ok", e.stored("claude", "A").State)
}

func TestFailuresAreLoggedByClass(t *testing.T) {
	var logs syncBuf
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	f := newFake("codex", "A", "tok")
	e := pollEnv(t, f)
	for _, c := range []struct {
		fetch      error
		cred, acct error
		want       string
	}{
		{fetch: &quota.HTTPError{Status: 500}, want: "codex: error (http 500)"},
		{fetch: errors.New("timeout"), want: "codex: error (timeout)"},
		{fetch: &quota.HTTPError{Status: 429}, want: "codex: rate_limited (http 429)"},
		{cred: quota.ErrExpired, want: "codex: login_stale (login expired)"},
		{acct: errors.New("quota: cannot read the codex login"), want: "codex: login_unreadable (cannot read the codex login)"},
		{fetch: &quota.HTTPError{Status: 401}, want: "codex: login_expired (http 401)"},
	} {
		f.set(func() {
			f.credErr, f.accountErr = c.cred, c.acct
			f.onFetch = func(context.Context, quota.Cred) (quota.Reading, error) { return quota.Reading{}, c.fetch }
		})
		e.advance(maxRateWait)
		e.hit(t, "")
		e.round()
		e.advance(pollEvery)
		e.round()
		assert.Contains(t, logs.String(), "[quota] "+c.want+"\n")
	}
}

func TestResultIsFiledUnderTheAccountThatWasAsked(t *testing.T) {
	f := newFake("claude", "A", "tokA")
	f.onFetch = func(context.Context, quota.Cred) (quota.Reading, error) {
		f.set(func() { f.id = quota.Identity{AccountID: "B"}; f.token = "tokB" }) // the login changes while the request is out
		return okReading(33), nil
	}
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	assert.Equal(t, 33.0, pct(e.stored("claude", "A"), "5h"))
	assert.Empty(t, e.stored("claude", "B").Windows)
	assert.Empty(t, e.hit(t, ""), "B is logged in now and has no reading")
}

// The login changes between "who is logged in" and "read the token": the token's own account is the one that gets the reading.
func TestResultFollowsTheTokenNotTheEarlierAnswer(t *testing.T) {
	f := newFake("claude", "A", "tokA")
	f.beforeCred = func() { f.set(func() { f.id, f.token = quota.Identity{AccountID: "B"}, "tokB" }) }
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
	assert.Equal(t, 10.0, pct(e.stored("claude", "B"), "5h"))
	assert.Empty(t, e.stored("claude", "A").Windows)
}

func TestBackoffAndLimitsFollowTheAccount(t *testing.T) {
	f := newFake("claude", "A", "tokA")
	f.onFetch = failing(429, time.Hour, true)
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round() // A: 1
	f.set(func() { f.id, f.token = quota.Identity{AccountID: "B"}, "tokB" })
	f.onFetch = nil
	e.advance(time.Minute)
	e.hit(t, "")
	e.round() // B: 2
	assert.Equal(t, "ok", e.stored("claude", "B").State)
	f.set(func() { f.id, f.token = quota.Identity{AccountID: "A"}, "tokA" })
	f.onFetch = failing(429, time.Hour, true)
	for i := 0; i < 10; i++ {
		e.advance(5 * time.Minute)
		e.hit(t, "refresh=1")
		e.round()
	}
	assert.EqualValues(t, 2, f.fetches.Load(), "A is still held off")
	e.advance(20 * time.Minute)
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 3, f.fetches.Load())
}

func TestScheduleSurvivesAnotherModuleOverTheSameDatabase(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	f := newFake("claude", "A", "tok")
	f.onFetch = failing(401, 0, false)
	e := newEnvAt(t, home, dir, f)
	e.hit(t, "")
	e.round()
	require.NoError(t, e.m.Stop(context.Background()))
	require.NoError(t, e.m.Close())

	e2 := newEnvAt(t, home, dir, f)
	e2.advance(10 * time.Minute)
	e2.hit(t, "")
	e2.round()
	assert.EqualValues(t, 1, f.fetches.Load(), "the refused fingerprint is remembered")
	f.set(func() { f.token = "new" })
	f.onFetch = failing(429, time.Hour, true)
	e2.advance(minGap)
	e2.round()
	assert.EqualValues(t, 2, f.fetches.Load())
	require.NoError(t, e2.m.Stop(context.Background()))
	require.NoError(t, e2.m.Close())

	e3 := newEnvAt(t, home, dir, f)
	e3.advance(20 * time.Minute)
	e3.hit(t, "refresh=1")
	e3.round()
	assert.EqualValues(t, 2, f.fetches.Load(), "the hold-off and the last start are remembered")
}

func TestNoRequestWithoutAScheduleWrite(t *testing.T) {
	f := newFake("claude", "A", "tok")
	e := pollEnv(t, f)
	_, err := e.m.store.db.Exec(`ALTER TABLE schedule RENAME TO away`)
	require.NoError(t, err)
	e.hit(t, "")
	e.round()
	assert.Zero(t, f.fetches.Load())
	_, err = e.m.store.db.Exec(`ALTER TABLE away RENAME TO schedule`)
	require.NoError(t, err)
	e.advance(minGap)
	e.round()
	assert.EqualValues(t, 1, f.fetches.Load())
}

func TestNoLoginHidesTheProviderButKeepsTheRow(t *testing.T) {
	f := newFake("codex", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	require.Len(t, e.hit(t, ""), 1)
	f.set(func() { f.accountErr = quota.ErrNoLogin })
	assert.Empty(t, e.hit(t, ""))
	f.set(func() { f.accountErr = nil })
	assert.Len(t, e.hit(t, ""), 1)
}

func TestSwitchingAccountIsAnnounced(t *testing.T) {
	f := newFake("claude", "A", "tokA")
	e := pollEnv(t, f)
	sub := e.c.Events.AddTestSubscriber()
	defer e.c.Events.RemoveTestSubscriber(sub)
	e.hit(t, "")
	e.round()
	e.advance(minGap)
	e.round()
	n := len(sub.SendCh())
	f.set(func() { f.id, f.token = quota.Identity{AccountID: "B"}, "tokB" })
	e.round()
	assert.Equal(t, n+1, len(sub.SendCh()), "one quota.changed for the switch alone")
}

func TestLogoutAndLoginAreAnnounced(t *testing.T) {
	f := newFake("codex", "A", "tok")
	e := pollEnv(t, f)
	sub := e.c.Events.AddTestSubscriber()
	defer e.c.Events.RemoveTestSubscriber(sub)
	e.hit(t, "")
	e.round()
	n := len(sub.SendCh())
	for i, err := range []error{quota.ErrNoLogin, nil} {
		f.set(func() { f.accountErr = err })
		e.round()
		e.round()
		assert.Equal(t, n+1+i, len(sub.SendCh()), "one quota.changed for each")
	}
}

func TestGetAnswersWhenTheDatabaseCannotBeOpened(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "quota.db"), 0o755))
	m := New(t.TempDir(), newFake("codex", "A", "tok"))
	_ = m.Init(core.New(core.CoreDeps{Config: &config.Config{DataDir: dir, Token: "t"}}))
	require.False(t, m.ready)
	assert.JSONEq(t, `{"readings":[],"sessions":{}}`, string(m.body()))
}

func TestUnreadableLoginIsNotALogout(t *testing.T) {
	f := newFake("codex", "A", "tok")
	e := pollEnv(t, f)
	e.hit(t, "")
	e.round()
	f.set(func() { f.accountErr = errors.New("half written") })
	assert.Len(t, e.hit(t, ""), 1, "a file that cannot be read for a moment changes nothing")
}

func TestRefusedTokenIsNotReadFromTheKeychainEveryRound(t *testing.T) {
	f := newFake("claude", "A", "old")
	f.onFetch = failing(401, 0, false)
	e := pollEnv(t, f)
	for i := 0; i < 120; i++ { // one hour in 30 second steps
		e.hit(t, "")
		e.round()
		e.advance(30 * time.Second)
	}
	assert.EqualValues(t, 1, f.fetches.Load())
	assert.LessOrEqual(t, f.creds.Load(), int32(12))
}

func TestStopReturnsWhileARequestHangs(t *testing.T) {
	f := newFake("claude", "A", "tok")
	started := make(chan struct{}, 4)
	f.onFetch = func(ctx context.Context, _ quota.Cred) (quota.Reading, error) {
		started <- struct{}{}
		<-ctx.Done()
		return quota.Reading{}, ctx.Err()
	}
	e := pollEnv(t, f)
	e.m.pollEvery = time.Hour
	require.NoError(t, e.m.Start(context.Background()))
	e.hit(t, "refresh=1")
	<-started
	for i := 0; i < 5; i++ { // the poller is busy: no second request, nothing queues a thread
		e.hit(t, "refresh=1")
	}
	stopped := make(chan error, 1)
	go func() { stopped <- e.m.Stop(context.Background()) }()
	select {
	case err := <-stopped:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return")
	}
	assert.EqualValues(t, 1, f.fetches.Load())
	assert.EqualValues(t, 1, f.maxFlight.Load())
}

func TestStopRacingTheEndOfARequestLosesNothing(t *testing.T) {
	for i := 0; i < 10; i++ {
		f := newFake("claude", "A", "tok")
		started, release := make(chan struct{}, 1), make(chan struct{})
		f.onFetch = func(ctx context.Context, _ quota.Cred) (quota.Reading, error) {
			started <- struct{}{}
			select {
			case <-release:
			case <-ctx.Done():
			}
			return okReading(21), nil
		}
		e := pollEnv(t, f)
		e.m.pollEvery = time.Hour
		require.NoError(t, e.m.Start(context.Background()))
		e.hit(t, "")
		e.m.wakePoller()
		<-started
		stopped := make(chan struct{})
		go func() { e.m.Stop(context.Background()); close(stopped) }()
		close(release)
		select {
		case <-stopped:
		case <-time.After(5 * time.Second):
			t.Fatal("Stop did not return")
		}
		rows, err := e.m.store.Readings()
		require.NoError(t, err)
		e.m.mu.Lock()
		inMemory := len(e.m.readings)
		e.m.mu.Unlock()
		assert.Len(t, rows, inMemory, "what was merged is on disk")
	}
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// The login token and what the provider says back never leave the poller: not in GET, the event, quota.db (nor its WAL) or the log.
// Every source meets every kind of answer in its own environment, and its fake server must have been asked.
func TestNothingSecretLeaksOutOfThePoller(t *testing.T) {
	const secret = "sentinel-token-9f3a"
	okBody := map[string]string{
		"claude": fmt.Sprintf(`{"five_hour":{"utilization":5,"resets_at":1766900000},"echo":%q,"seven_day":{"utilization":"%s"}}`, secret, secret),
		"codex":  fmt.Sprintf(`{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":5,"limit_window_seconds":18000}},"echo":%q}`, secret),
		"grok":   fmt.Sprintf(`{"creditUsagePercent":5,"subscriptionTier":"SUBSCRIPTION_TIER_PRO","echo":%q}`, secret),
	}
	// Gemini swaps its refresh token first; its three tokens and the OAuth client's secret all carry the sentinel
	geminiOK := map[string]string{
		"/token":                        fmt.Sprintf(`{"access_token":%q,"expires_in":3600,"echo":%q}`, secret+"-minted", secret),
		"/v1internal:loadCodeAssist":    fmt.Sprintf(`{"cloudaicompanionProject":"p","paidTier":{"name":"Pro"},"echo":%q}`, secret),
		"/v1internal:retrieveUserQuota": fmt.Sprintf(`{"buckets":[{"modelId":"gemini-2.5-pro","remainingFraction":0.5}],"echo":%q}`, secret),
	}
	setup := map[string]func(t *testing.T, home, url string) quota.Source{
		"gemini": func(t *testing.T, home, url string) quota.Source {
			dir := filepath.Join(home, ".gemini")
			require.NoError(t, os.MkdirAll(dir, 0o700))
			creds := filepath.Join(dir, "oauth_creds.json")
			require.NoError(t, os.WriteFile(creds, []byte(fmt.Sprintf(`{"access_token":%q,"refresh_token":%q,"expiry_date":%d}`,
				secret, secret+"-refresh", time.Now().Add(-time.Hour).UnixMilli())), 0o600))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "google_accounts.json"), []byte(`{"active":"leak@example.com"}`), 0o600))
			old := time.Now().Add(-time.Minute)
			require.NoError(t, os.Chtimes(creds, old, old))
			src := quota.NewGemini(home, "h")
			src.BaseURL, src.TokenURL = url, url+"/token"
			src.FindClient = func() (string, string, bool) { return "fake-client-id", secret + "-client", true }
			return src
		},
		"claude": func(t *testing.T, home, url string) quota.Source {
			login(t, home, uuidA)
			require.NoError(t, os.MkdirAll(filepath.Join(home, ".claude"), 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(home, ".claude", ".credentials.json"),
				[]byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"expiresAt":%d}}`, secret, time.Now().Add(24*time.Hour).UnixMilli())), 0o600))
			src := quota.NewClaude(home, filepath.Join(home, ".claude"), "", nil)
			src.BaseURL = url
			return src
		},
		"codex": func(t *testing.T, home, url string) quota.Source {
			require.NoError(t, os.MkdirAll(filepath.Join(home, ".codex"), 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(home, ".codex", "auth.json"),
				[]byte(fmt.Sprintf(`{"tokens":{"access_token":%q,"account_id":"acct-leak"}}`, secret)), 0o600))
			src := quota.NewCodex(filepath.Join(home, ".codex"), "h")
			src.BaseURL = url
			return src
		},
		"grok": func(t *testing.T, home, url string) quota.Source {
			require.NoError(t, os.MkdirAll(filepath.Join(home, ".grok"), 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(home, ".grok", "auth.json"),
				[]byte(fmt.Sprintf(`{"https://auth.x.ai":{"key":%q,"user_id":"u-leak","team_id":"t-leak","email":"leak@example.com"}}`, secret)), 0o600))
			src := quota.NewGrok(filepath.Join(home, ".grok"), "h")
			src.BaseURL = url
			return src
		},
	}
	for _, prov := range []string{"claude", "codex", "grok", "gemini"} {
		for _, md := range []string{"ok", "401", "429", "garbage", "swap refused"} {
			if md == "swap refused" && prov != "gemini" {
				continue
			}
			t.Run(prov+"/"+md, func(t *testing.T) {
				var asked atomic.Int32
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					asked.Add(1)
					switch md {
					case "ok":
						if prov == "gemini" {
							fmt.Fprint(w, geminiOK[r.URL.Path])
						} else {
							fmt.Fprint(w, okBody[prov])
						}
					case "swap refused": // what a rejected swap says back carries every token and the client secret
						w.WriteHeader(400)
						fmt.Fprint(w, `{"error":"invalid_grant","error_description":"`+secret+" "+secret+"-refresh "+secret+"-minted "+secret+"-client"+`"}`)
					case "401":
						w.WriteHeader(401)
						fmt.Fprint(w, "bad token "+secret)
					case "429":
						w.Header().Set("Retry-After", "0")
						w.WriteHeader(429)
						fmt.Fprint(w, "slow down "+secret)
					default:
						fmt.Fprint(w, "<html>"+secret)
					}
				}))
				defer srv.Close()
				var logs syncBuf
				log.SetOutput(&logs)
				defer log.SetOutput(os.Stderr)

				home, dir := t.TempDir(), t.TempDir()
				e := newEnvAt(t, home, dir, setup[prov](t, home, srv.URL))
				sub := e.c.Events.AddTestSubscriber()
				defer e.c.Events.RemoveTestSubscriber(sub)

				var seen []string
				collect := func() {
					for len(sub.SendCh()) > 0 {
						seen = append(seen, string(<-sub.SendCh()))
					}
					for _, f := range []string{"quota.db", "quota.db-wal", "quota.db-shm"} {
						if b, err := os.ReadFile(filepath.Join(dir, f)); err == nil {
							seen = append(seen, string(b))
						}
					}
				}
				e.advance(20 * time.Minute)
				e.hit(t, "")
				e.round()
				body, err := json.Marshal(e.hit(t, ""))
				require.NoError(t, err)
				seen = append(seen, string(body))
				collect()
				require.NoError(t, e.m.Stop(context.Background()))
				require.NoError(t, e.m.Close())
				collect()
				seen = append(seen, logs.String())
				assert.GreaterOrEqual(t, asked.Load(), int32(1), "the fake server was never asked: the cell tests nothing")
				for i, s := range seen {
					assert.False(t, strings.Contains(s, secret), "item %d holds the token", i)
				}
			})
		}
	}
}

func twoClaudes(t *testing.T) (a, b *fakeSource, e *env) {
	a, b = newFake("claude", "A", "ta"), newFake("claude", "B", "tb")
	a.key, b.key = "claude:/x/a", "claude:/x/b"
	return a, b, pollEnv(t, a, b)
}

func accountsOf(rs []quota.Reading) map[string]string {
	out := map[string]string{}
	for _, r := range rs {
		out[r.AccountID] = r.State
	}
	return out
}

func TestTwoClaudeSourcesPollAndBackOffApart(t *testing.T) {
	a, b, e := twoClaudes(t)
	b.onFetch = failing(429, time.Hour, true)
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 1, a.fetches.Load())
	assert.EqualValues(t, 1, b.fetches.Load())
	e.advance(16 * time.Minute)
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 2, a.fetches.Load(), "A is due again")
	assert.EqualValues(t, 1, b.fetches.Load(), "B is held off for an hour")
	assert.Equal(t, map[string]string{"A": "ok", "B": "rate_limited"}, accountsOf(e.hit(t, "")))
}

func TestOneUnreadableIdentityKeepsTheOthersTimerAndLog(t *testing.T) {
	a, b, e := twoClaudes(t)
	e.hit(t, "")
	e.round()
	b.set(func() { b.accountErr = errors.New("rewriting") })
	e.round() // B's first miss starts its 30 second clock; A answering must not wipe it
	e.m.mu.Lock()
	_, started := e.m.misread["claude:/x/b"]
	e.m.mu.Unlock()
	assert.True(t, started)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	e.advance(31 * time.Second)
	e.round()
	assert.Equal(t, map[string]string{"A": "ok", "B": "login_unreadable"}, accountsOf(e.hit(t, "")))
	e.advance(15 * time.Minute) // A is due again and answers "ok"
	e.hit(t, "")
	e.round() // A's "ok" says nothing about B: the log does not say B is fine again
	assert.EqualValues(t, 2, a.fetches.Load())
	assert.NotContains(t, buf.String(), "ok again")
}

// An added account's log line names its directory's last part, never the whole path.
func TestAddedAccountLogNamesItsDirectory(t *testing.T) {
	a, b := newFake("claude", "A", "ta"), newFake("claude", "B", "tb")
	b.key, b.credErr = "claude:/x/accounts/claude/b1", errors.New("broken")
	e := pollEnv(t, a)
	e.m.WithAccounts(func() []quota.Source { return []quota.Source{b} }, nil)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	e.hit(t, "")
	e.round()
	assert.Contains(t, buf.String(), "[quota] claude/b1: login_unreadable")
	assert.NotContains(t, buf.String(), "/x/accounts")
}

func TestAddedAccountIsPolledAndARemovedOneLeavesGET(t *testing.T) {
	a, b := newFake("claude", "A", "ta"), newFake("claude", "B", "tb")
	a.key, b.key = "claude:/x/a", "claude:/x/b"
	e := pollEnv(t, a)
	var mu sync.Mutex
	var extra []quota.Source
	e.m.WithAccounts(func() []quota.Source {
		mu.Lock()
		defer mu.Unlock()
		return append([]quota.Source(nil), extra...)
	}, nil)
	setExtra := func(s ...quota.Source) { mu.Lock(); extra = s; mu.Unlock() }
	e.hit(t, "")
	e.round()
	assert.EqualValues(t, 0, b.fetches.Load())
	assert.Equal(t, map[string]string{"A": "ok"}, accountsOf(e.hit(t, "")))
	setExtra(b)
	e.advance(time.Minute)
	e.round()
	assert.EqualValues(t, 1, b.fetches.Load(), "the next round asks the new account")
	assert.Equal(t, map[string]string{"A": "ok", "B": "ok"}, accountsOf(e.hit(t, "")))
	setExtra()
	assert.Equal(t, map[string]string{"A": "ok"}, accountsOf(e.hit(t, "")), "its reading is no longer served")
	assert.Equal(t, "ok", e.stored("claude", "B").State, "but it stays on record")
}

type fullBody struct {
	Readings []quota.Reading
	Sessions map[string]string
}

func (e *env) full(t *testing.T) fullBody {
	t.Helper()
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/quota", nil))
	require.Equal(t, 200, rec.Code)
	var out fullBody
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

func TestSelectedMarksTheHostsAccountOncePerProvider(t *testing.T) {
	a, b, e := twoClaudes(t)
	g := newFake("grok", "G", "tg")
	e.m.sources, e.m.fixed = []quota.Source{a, g}, map[string]bool{a.Key(): true, g.Key(): true} // A and Grok are fixed, B is added below
	pick := ""
	e.m.WithAccounts(func() []quota.Source { return []quota.Source{b} }, func(string) string { return pick })
	e.hit(t, "")
	e.round()
	selectedOf := func() map[string]bool {
		out := map[string]bool{}
		for _, r := range e.full(t).Readings {
			out[r.AccountID] = r.Selected
		}
		return out
	}
	assert.Equal(t, map[string]bool{"A": true, "B": false, "G": true}, selectedOf(), "no pick: the fixed source")
	pick = "/x/b"
	assert.Equal(t, map[string]bool{"A": false, "B": true, "G": true}, selectedOf())
	stored, err := e.m.store.Readings()
	require.NoError(t, err)
	for _, r := range stored {
		assert.False(t, r.Selected, "the mark is never written to the database")
	}
}

func TestSessionsAreTheLast48HoursCappedAt512(t *testing.T) {
	e := pollEnv(t, newFake("claude", "A", "ta"))
	now := e.clk.UnixMilli()
	since := now - 48*60*60*1000
	for id, at := range map[string]int64{"edge": since, "old": since - 1, "new": now} {
		_, err := e.m.store.Seen(id, "claude", "A-"+id, at)
		require.NoError(t, err)
	}
	got := e.full(t).Sessions
	assert.Equal(t, map[string]string{"edge": "A-edge", "new": "A-new"}, got)
	for i := 0; i < 600; i++ {
		_, err := e.m.store.Seen(fmt.Sprintf("s%03d", i), "claude", "A", now-int64(i))
		require.NoError(t, err)
	}
	got = e.full(t).Sessions
	assert.Len(t, got, 512)
	assert.Contains(t, got, "s000", "the newest stay")
	assert.NotContains(t, got, "s599", "the oldest go")
	assert.NotNil(t, pollEnv(t, newFake("claude", "A", "ta")).full(t).Sessions, "an empty answer is {} not null")
}

// An added account's directory is as tight as the default one: its token, and what the server says back, reach no log, event or GET.
func TestNothingSecretLeaksFromAnAddedAccountDir(t *testing.T) {
	const secret = "FAKE-TOKEN-do-not-leak"
	for _, md := range []string{"ok", "401", "429", "garbage"} {
		t.Run(md, func(t *testing.T) {
			var asked atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				asked.Add(1)
				switch md {
				case "ok":
					fmt.Fprintf(w, `{"five_hour":{"utilization":5,"resets_at":1766900000},"echo":%q}`, secret)
				case "401":
					w.WriteHeader(401)
					fmt.Fprint(w, "bad token "+secret)
				case "429":
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(429)
					fmt.Fprint(w, "slow down "+secret)
				default:
					fmt.Fprint(w, "<html>"+secret)
				}
			}))
			defer srv.Close()
			var logs syncBuf
			log.SetOutput(&logs)
			defer log.SetOutput(os.Stderr)

			home, dir, acct := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "ab12cd34")
			require.NoError(t, os.MkdirAll(acct, 0o700))
			require.NoError(t, os.WriteFile(filepath.Join(acct, ".claude.json"),
				[]byte(`{"oauthAccount":{"accountUuid":"`+uuidB+`","organizationUuid":"o","emailAddress":"b@example.com"}}`), 0o600))
			require.NoError(t, os.WriteFile(filepath.Join(acct, ".credentials.json"),
				[]byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"expiresAt":%d}}`, secret, time.Now().Add(24*time.Hour).UnixMilli())), 0o600))
			src := quota.NewClaude(home, acct, "", nil)
			src.BaseURL = srv.URL
			e := newEnvAt(t, home, dir, newFake("grok", "G", "tg"))
			e.m.WithAccounts(func() []quota.Source { return []quota.Source{src} }, nil)
			sub := e.c.Events.AddTestSubscriber()
			defer e.c.Events.RemoveTestSubscriber(sub)

			e.advance(20 * time.Minute)
			e.hit(t, "")
			e.round()
			seen := []string{}
			body, err := json.Marshal(e.hit(t, ""))
			require.NoError(t, err)
			seen = append(seen, string(body))
			for len(sub.SendCh()) > 0 {
				seen = append(seen, string(<-sub.SendCh()))
			}
			require.NoError(t, e.m.Stop(context.Background()))
			require.NoError(t, e.m.Close())
			for _, f := range []string{"quota.db", "quota.db-wal", "quota.db-shm"} {
				if b, err := os.ReadFile(filepath.Join(dir, f)); err == nil {
					seen = append(seen, string(b))
				}
			}
			seen = append(seen, logs.String())
			assert.GreaterOrEqual(t, asked.Load(), int32(1), "the fake server was never asked: the test checks nothing")
			for i, s := range seen {
				assert.False(t, strings.Contains(s, secret), "item %d holds the token", i)
				assert.False(t, strings.Contains(s, acct), "item %d holds the directory", i)
			}
		})
	}
}
