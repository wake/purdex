package git

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/middleware"
	"github.com/wake/purdex/internal/module/agent"
)

const reviewURL = base + "review"

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// reviewModule is a module whose conversation works in a repo with a github origin, a fake gh and a clock of its own.
func reviewModule(t *testing.T, steps ...step) (*Module, string, string, *clock) {
	t.Helper()
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	gitIn(t, d, "remote", "add", "origin", "https://FAKE-TOKEN-do-not-leak@github.com/o/r.git")
	bin, ghDir := fakeGH(t, steps...)
	m := newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}, &fakeWorker{})
	m.gh.bin = bin
	clk := &clock{t: time.Unix(1_000_000, 0)}
	m.now = clk.now
	return m, d, ghDir, clk
}

func asAdmin(m *Module, ctx context.Context) *httptest.ResponseRecorder {
	return m.do(devices.WithAdmin(ctx), reviewURL)
}

func execs(t *testing.T, ghDir string) int {
	t.Helper()
	n, _ := os.ReadFile(filepath.Join(ghDir, "n"))
	if len(n) == 0 {
		return 0
	}
	c, err := strconv.Atoi(strings.TrimSpace(string(n)))
	require.NoError(t, err)
	return c
}

// ghStarts is how many gh processes have started so far, counted on our side: a fake gh that a short deadline kills early leaves
// no record for execs. Compare two readings.
func ghStarts() (n int64) {
	for _, s := range execstat.Tags() {
		if strings.HasPrefix(s.Name, "gh.") {
			n += s.Total
		}
	}
	return n
}

func okPR(n int) step {
	return step{out: prJSON(pr(n, "OPEN", run("a", "COMPLETED", "SUCCESS", "2026-01-01T00:00:00Z")))}
}

func TestReview_BodyAndCacheForSixtySeconds(t *testing.T) {
	m, _, ghDir, clk := reviewModule(t, okPR(1), okPR(2))
	rec := asAdmin(m, context.Background())
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got Review
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, 1, got.PR.Number)
	assert.Equal(t, 1, got.Checks.Passed)
	assert.Contains(t, rec.Body.String(), `"branch":"main"`)

	clk.add(59 * time.Second)
	asAdmin(m, context.Background())
	assert.Equal(t, 1, execs(t, ghDir), "inside the 60 seconds")
	clk.add(2 * time.Second)
	rec = asAdmin(m, context.Background())
	assert.Equal(t, 2, execs(t, ghDir), "expired")
	assert.Contains(t, rec.Body.String(), `"number":2`)
}

// The App cannot tell which branch was checked out when the daemon looked: the answer says it.
func TestReview_TheAnswerNamesTheBranchThatWasAsked(t *testing.T) {
	m, d, _, _ := reviewModule(t, okPR(1), okPR(2))
	for _, b := range []string{"feat/a", "main", "feat/a"} {
		gitIn(t, d, "checkout", "-q", "-B", b)
		assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"branch":"`+b+`"`)
	}
}

func TestReview_ErrorsAreAnsweredAndCached(t *testing.T) {
	cases := []struct {
		name   string
		s      step
		status int
		code   string
	}{
		{"unauthenticated", step{code: 4, errOut: "FAKE-TOKEN-do-not-leak"}, 503, "cli_unauthenticated"},
		{"rate limited", step{code: 1, errOut: "rate limit"}, 503, "rate_limited"},
		{"timeout", step{raw: "exec /bin/sleep 5"}, 504, "provider_timeout"},
		{"failed", step{code: 1, errOut: "boom"}, 502, "provider_failed"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m, _, _, _ := reviewModule(t, c.s)
			before := ghStarts()
			if c.code == "provider_timeout" {
				m.gh.timeout = 300 * time.Millisecond
			}
			for range 2 {
				rec := asAdmin(m, context.Background())
				assert.Equal(t, c.status, rec.Code, rec.Body.String())
				assert.Equal(t, c.code, errCode(t, rec))
				assert.NotContains(t, rec.Body.String(), "FAKE-TOKEN")
			}
			assert.EqualValues(t, 1, ghStarts()-before, "the failure is cached too")
		})
	}
	t.Run("missing", func(t *testing.T) {
		m, _, _, _ := reviewModule(t)
		m.gh.bin = filepath.Join(t.TempDir(), "nope")
		rec := asAdmin(m, context.Background())
		assert.Equal(t, 503, rec.Code)
		assert.Equal(t, "cli_missing", errCode(t, rec))
	})
}

func TestReview_NoUsableOriginAndDetached(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t)
	gitIn(t, d, "remote", "set-url", "origin", "https://gitlab.example/o/r")
	rec := asAdmin(m, context.Background())
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "remote_unsupported", errCode(t, rec))
	gitIn(t, d, "remote", "remove", "origin")
	assert.Equal(t, "remote_unsupported", errCode(t, asAdmin(m, context.Background())))
	gitIn(t, d, "remote", "add", "origin", "git@github.com:o/r.git")
	gitIn(t, d, "checkout", "-q", "--detach")
	rec = asAdmin(m, context.Background())
	assert.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `{"provider":"github","pr":null}`, rec.Body.String())
	assert.Equal(t, 0, execs(t, ghDir), "none of these asks gh")
}

func TestReview_AdminOnlyAndAddressingErrors(t *testing.T) {
	m, _, ghDir, _ := reviewModule(t, okPR(1))
	for name, ctx := range map[string]context.Context{
		"no mark (a ticket)": context.Background(),
		"device":             devices.WithPrincipal(context.Background(), devices.Principal{ID: "d_aaaaaaaaaaaa"}),
		"device with admin":  devices.WithAdmin(devices.WithPrincipal(context.Background(), devices.Principal{ID: "d_aaaaaaaaaaaa"})),
		"another host":       middleware.WithPrincipal(devices.WithAdmin(context.Background()), middleware.Principal{Kind: middleware.PrincipalHost}),
	} {
		rec := m.do(ctx, reviewURL)
		assert.Equal(t, 403, rec.Code, name)
		assert.Equal(t, "forbidden", errCode(t, rec), name)
	}
	assert.Equal(t, 0, execs(t, ghDir))
	assert.Equal(t, "provider_unsupported", errCode(t, m.do(devices.WithAdmin(context.Background()), "/api/conversations/codex/"+sid+"/git/review")))
	assert.Equal(t, "bad_session_id", errCode(t, m.do(devices.WithAdmin(context.Background()), "/api/conversations/claude/x/git/review")))
	m.panes = fakePanes{}
	assert.Equal(t, "session_not_live", errCode(t, asAdmin(m, context.Background())))
}

// blockingGH is a fake gh that waits for the test to open its FIFO.
func blockingGH(t *testing.T) (step, string) {
	t.Helper()
	fifo := filepath.Join(t.TempDir(), "go")
	require.NoError(t, syscall.Mkfifo(fifo, 0o600))
	return step{raw: "read x < " + fifo + "\n" + "printf '%s\\n' '" + prJSON(pr(1, "OPEN")) + "'"}, fifo
}

func release(t *testing.T, fifo string) {
	t.Helper()
	f, err := os.OpenFile(fifo, os.O_WRONLY, 0)
	require.NoError(t, err)
	f.WriteString("go\n")
	f.Close()
}

func waitStarted(t *testing.T, ghDir string) {
	t.Helper()
	require.Eventually(t, func() bool { _, err := os.Stat(filepath.Join(ghDir, "args.1")); return err == nil }, 10*time.Second, 5*time.Millisecond)
}

func TestReview_ConcurrentAsksRunOnceAndSurviveACallerLeaving(t *testing.T) {
	blocked, fifo := blockingGH(t)
	m, _, ghDir, _ := reviewModule(t, blocked)
	ctx1, cancel1 := context.WithCancel(context.Background())
	left := make(chan struct{})
	recs := make([]*httptest.ResponseRecorder, 4)
	var wg sync.WaitGroup
	for i := range recs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx := context.Background()
			if i == 0 {
				ctx = ctx1
				defer close(left)
			}
			recs[i] = asAdmin(m, ctx)
		}()
	}
	waitStarted(t, ghDir)
	cancel1() // the first caller leaves while gh still runs
	select {
	case <-left:
	case <-time.After(10 * time.Second):
		t.Error("the caller that left is still waiting")
	}
	release(t, fifo)
	wg.Wait()
	for _, rec := range recs[1:] {
		assert.Equal(t, 200, rec.Code, rec.Body.String())
	}
	assert.Equal(t, 1, execs(t, ghDir))
}

func TestReview_AFullCacheOfRunningLookupsIsBusy(t *testing.T) {
	blocked, fifo := blockingGH(t)
	m, d, ghDir, _ := reviewModule(t, blocked, okPR(2))
	m.reviewMax = 1
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- asAdmin(m, context.Background()) }()
	waitStarted(t, ghDir)
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second) // a wrong answer here would wait for the blocked gh
	defer cancel()
	assert.Equal(t, "busy", errCode(t, asAdmin(m, ctx)), "nothing to evict: the running lookup stays and no other is added")
	gitIn(t, d, "checkout", "-q", "main")
	release(t, fifo)
	require.Equal(t, 200, (<-first).Code)
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
	assert.Equal(t, 1, execs(t, ghDir), "the first branch was not asked a second time, the other not at all")
}

func TestReview_ALookupThatWaitedForASlotDoesNotRunOnceTheLimitIsOn(t *testing.T) {
	limited, fifo := blockingGH(t)
	limited.raw, limited.errOut, limited.code = "read x < "+fifo, "API rate limit exceeded", 1
	m, d, ghDir, _ := reviewModule(t, limited, okPR(2))
	m.ghSem <- struct{}{} // one slot left
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- asAdmin(m, context.Background()) }()
	waitStarted(t, ghDir)
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	second := make(chan *httptest.ResponseRecorder)
	go func() { second <- asAdmin(m, context.Background()) }()
	require.Eventually(t, func() bool { m.mu.Lock(); defer m.mu.Unlock(); return len(m.reviews) == 2 }, 10*time.Second, 5*time.Millisecond, "the second is in, waiting for the slot")
	release(t, fifo)
	assert.Equal(t, "rate_limited", errCode(t, <-first))
	assert.Equal(t, "rate_limited", errCode(t, <-second))
	assert.Equal(t, 1, execs(t, ghDir), "the one that waited did not ask gh")
}

func TestReview_ARunningLookupStartsNoSecondGHOnceTheLimitIsOn(t *testing.T) {
	limited, fifoA := blockingGH(t)
	limited.raw, limited.errOut, limited.code = "read x < "+fifoA, "API rate limit exceeded", 1
	empty, fifoB := blockingGH(t)
	empty.raw = "read x < " + fifoB + "\necho '[]'"
	m, d, ghDir, clk := reviewModule(t, limited, empty, okPR(3))
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- asAdmin(m, context.Background()) }()
	waitStarted(t, ghDir)
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	second := make(chan *httptest.ResponseRecorder)
	go func() { second <- asAdmin(m, context.Background()) }()
	require.Eventually(t, func() bool { _, err := os.Stat(filepath.Join(ghDir, "args.2")); return err == nil }, 10*time.Second, 5*time.Millisecond,
		"the second lookup asks for its open ones")
	release(t, fifoA)
	assert.Equal(t, "rate_limited", errCode(t, <-first))
	clk.add(time.Minute)
	release(t, fifoB) // no open one: it would go on to ask for the closed ones
	assert.Equal(t, "rate_limited", errCode(t, <-second))
	assert.Equal(t, 2, execs(t, ghDir), "no gh process starts under the limit, not even a lookup's second")

	clk.add(14 * time.Minute) // fifteen from gh's answer: the lookup the pause stopped did not push it back
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
	assert.Equal(t, 3, execs(t, ghDir))
}

func TestReview_AnotherRepoOnTheSameBranchIsAnotherLookup(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t, okPR(1), okPR(2))
	require.Equal(t, 200, asAdmin(m, context.Background()).Code)
	gitIn(t, d, "remote", "set-url", "origin", "git@github.com:o/other.git")
	assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"number":2`)
	assert.Contains(t, readFile(t, ghDir, "args.2"), "-R\no/other\n")
}

func TestReview_AStuckGHDoesNotHoldTheGitSlots(t *testing.T) {
	blocked, fifo := blockingGH(t)
	m, _, ghDir, _ := reviewModule(t, blocked)
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- asAdmin(m, context.Background()) }()
	waitStarted(t, ghDir)
	assert.Equal(t, 0, len(m.sem), "the git slots are free while gh runs")
	rec := m.get(base + "status")
	assert.Equal(t, 200, rec.Code, rec.Body.String())
	release(t, fifo)
	assert.Equal(t, 200, (<-done).Code)
}

func TestReview_RateLimitStopsGHForFifteenMinutes(t *testing.T) {
	m, d, ghDir, clk := reviewModule(t, okPR(1), step{code: 1, errOut: "API rate limit exceeded"}, okPR(3))
	m.ghWait = 30 * time.Millisecond
	require.Equal(t, 200, asAdmin(m, context.Background()).Code) // branch main: cached
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	assert.Equal(t, "rate_limited", errCode(t, asAdmin(m, context.Background())))
	gitIn(t, d, "checkout", "-q", "-b", "b3")
	clk.add(61 * time.Second)
	for range maxGH { // every gh slot taken: under the pause an ask is answered at once, it does not queue for one
		m.ghSem <- struct{}{}
	}
	rec := asAdmin(m, context.Background())
	assert.Equal(t, "rate_limited", errCode(t, rec))
	assert.Equal(t, 2, execs(t, ghDir), "no gh while the limit holds")
	gitIn(t, d, "checkout", "-q", "main")
	rec = asAdmin(m, context.Background()) // expired by now, but the limit is on: no gh either
	assert.Equal(t, "rate_limited", errCode(t, rec))
	assert.Equal(t, 2, execs(t, ghDir))
	for range maxGH {
		<-m.ghSem
	}

	clk.add(15*time.Minute - 61*time.Second) // counted from gh's answer: asking meanwhile did not push it back
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
	assert.Equal(t, 3, execs(t, ghDir))
}

func TestReview_CachedSuccessIsServedDuringTheLimit(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t, okPR(1), step{code: 1, errOut: "rate limit"})
	require.Equal(t, 200, asAdmin(m, context.Background()).Code)
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	require.Equal(t, "rate_limited", errCode(t, asAdmin(m, context.Background())))
	gitIn(t, d, "checkout", "-q", "main")
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
	assert.Equal(t, 2, execs(t, ghDir))
}

func TestReview_BusyIsNotCachedAndTheCacheIsBounded(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t, okPR(1), okPR(2), okPR(3), okPR(4))
	m.ghWait = 30 * time.Millisecond
	for range maxGH {
		m.ghSem <- struct{}{}
	}
	rec := asAdmin(m, context.Background())
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "busy", errCode(t, rec))
	for range maxGH {
		<-m.ghSem
	}
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code, "busy was not remembered")

	m.reviewMax = 2
	for _, b := range []string{"b2", "b3", "b4"} {
		gitIn(t, d, "checkout", "-q", "-b", b)
		asAdmin(m, context.Background())
	}
	m.mu.Lock()
	assert.LessOrEqual(t, len(m.reviews), 2)
	m.mu.Unlock()
	assert.Equal(t, 4, execs(t, ghDir))
}
