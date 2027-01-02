package git

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	otherBase = "https://other.example.invalid"
	giteaURL  = teaBase + "/o/r"
)

func testGate() (*gate, *clock) {
	clk := &clock{t: time.Unix(1_000_000, 0)}
	return &gate{now: clk.now}, clk
}

func TestGate_PerMinuteIsASlidingWindowPerServer(t *testing.T) {
	g, clk := testGate()
	require.NoError(t, g.admit(teaBase, teaPerMinute))
	clk.add(30 * time.Second)
	for range teaPerMinute - 1 {
		require.NoError(t, g.admit(teaBase, teaPerMinute))
	}
	assert.ErrorIs(t, g.admit(teaBase, teaPerMinute), errRateLimited, "the 13th")
	assert.NoError(t, g.admit(teaBase, 0), "over the allowance is no pause")
	assert.NoError(t, g.admit(otherBase, teaPerMinute))
	clk.add(29 * time.Second)
	assert.ErrorIs(t, g.admit(teaBase, teaPerMinute), errRateLimited)
	clk.add(time.Second)
	assert.NoError(t, g.admit(teaBase, teaPerMinute), "the first has left the window")
	assert.ErrorIs(t, g.admit(teaBase, teaPerMinute), errRateLimited, "only that one")
}

func TestGate_LimitedExtendsAndNeverShortens(t *testing.T) {
	g, clk := testGate()
	g.limited(teaBase, 10*time.Minute)
	g.limited(teaBase, time.Minute)
	clk.add(9 * time.Minute)
	assert.ErrorIs(t, g.admit(teaBase, 0), errRateLimited)
	g.limited(teaBase, 5*time.Minute)
	clk.add(4 * time.Minute)
	assert.ErrorIs(t, g.admit(teaBase, teaPerMinute), errRateLimited)
	clk.add(time.Minute)
	assert.NoError(t, g.admit(teaBase, 0))

	g.limited(githubServer, 15*time.Minute)
	clk.add(time.Minute)
	g.limited(githubServer, 15*time.Minute) // another gh that was already running
	clk.add(14 * time.Minute)
	assert.NoError(t, g.admit(githubServer, 0), "GitHub's pause is not pushed back")
}

func TestGate_WhatIsOverIsForgotten(t *testing.T) {
	g, clk := testGate()
	g.limited(teaBase, time.Minute)
	require.NoError(t, g.admit(otherBase, teaPerMinute))
	clk.add(2 * time.Minute)
	require.NoError(t, g.admit(githubServer, 0))
	assert.Empty(t, g.servers)
}

func TestGate_TwoAtOnceForTheLastAllowance(t *testing.T) {
	g, _ := testGate()
	for range teaPerMinute - 1 {
		require.NoError(t, g.admit(teaBase, teaPerMinute))
	}
	var ok atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if g.admit(teaBase, teaPerMinute) == nil {
				ok.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	assert.EqualValues(t, 1, ok.Load())
}

func twoLogins() step {
	return step{out: loginJSON(giteaLogin("work", teaBase, "ssh.example.invalid", "true"), giteaLogin("home", otherBase, "", "false"))}
}

// found is the two calls of one lookup that finds pull request n, and no checks.
func found(n int) []step { return []step{okJSON([]giteaPR{gpr(n, "main")}), combined()} }

func rateLimited(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	assert.Equal(t, "rate_limited", errCode(t, rec))
}

func TestGiteaReview_BodyCacheAndOneLookupAtATime(t *testing.T) {
	m, _, dir, clk := giteaModule(t, giteaURL, append(append([]step{twoLogins()}, found(1)...), twoLogins(), found(2)[0], found(2)[1])...)
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := asAdmin(m, context.Background())
			assert.Equal(t, 200, rec.Code, rec.Body.String())
			assert.JSONEq(t, `{"provider":"gitea","branch":"main","pr":{"number":1,"url":"https://git.example.invalid/o/r/pulls/1","title":"t","state":"open","draft":false}}`, rec.Body.String())
		}()
	}
	wg.Wait()
	assert.Equal(t, 3, execs(t, dir), "the list, and one lookup")
	clk.add(61 * time.Second)
	assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"number":2`)
	assert.Equal(t, 6, execs(t, dir))
}

func TestGiteaReview_DetachedAsksNothing(t *testing.T) {
	m, d, dir, _ := giteaModule(t, giteaURL, twoLogins())
	gitIn(t, d, "checkout", "-q", "--detach")
	assert.JSONEq(t, `{"provider":"gitea","pr":null}`, asAdmin(m, context.Background()).Body.String())
	assert.Equal(t, 1, execs(t, dir))
}

func TestGiteaReview_ServersAndAccountsShareNoAnswer(t *testing.T) {
	steps := append([]step{twoLogins()}, found(1)...)
	steps = append(steps, found(2)...)
	steps = append(steps, step{out: loginJSON(giteaLogin("second", teaBase, "", "true"))})
	steps = append(steps, found(3)...)
	m, d, dir, clk := giteaModule(t, giteaURL, steps...)
	assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"number":1`)
	gitIn(t, d, "remote", "set-url", "origin", otherBase+"/o/r")
	assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"number":2`, "the same owner/repo on another server")
	assert.Contains(t, readFile(t, dir, "args.4"), "--login\nhome\n")

	gitIn(t, d, "remote", "set-url", "origin", giteaURL)
	m.tea.loginsTill = time.Time{} // the account changed; the first answer is still in the cache
	clk.add(time.Second)
	assert.Contains(t, asAdmin(m, context.Background()).Body.String(), `"number":3`)
}

func TestGiteaReview_APauseIsPerServerAndShared(t *testing.T) {
	m, d, dir, clk := giteaModule(t, giteaURL, twoLogins(), answer(429, "slow down", "Retry-After: 600"), twoLogins(), found(2)[0], found(2)[1],
		twoLogins(), found(3)[0], found(3)[1])
	rateLimited(t, asAdmin(m, context.Background()))
	clk.add(61 * time.Second) // the cached failure is gone: no retry, the pause answers
	rateLimited(t, asAdmin(m, context.Background()))
	gitIn(t, d, "remote", "set-url", "origin", "git@ssh.example.invalid:o/r")
	rateLimited(t, asAdmin(m, context.Background()))
	assert.Equal(t, 3, execs(t, dir), "the list (twice by now) and the one call that got the 429")
	assert.False(t, m.gh.paused(), "gh is not stopped")

	gitIn(t, d, "remote", "set-url", "origin", otherBase+"/o/r")
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code, "nor another server")
	clk.add(10 * time.Minute)
	gitIn(t, d, "remote", "set-url", "origin", giteaURL)
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
}

func TestGiteaReview_GitHubsPauseDoesNotStopGitea(t *testing.T) {
	m, d, _, _ := giteaModule(t, "git@github.com:o/r.git", append([]step{twoLogins()}, found(1)...)...)
	bin, ghDir := fakeGH(t, step{code: 1, errOut: "API rate limit exceeded"})
	m.gh.bin = bin
	rateLimited(t, asAdmin(m, context.Background()))
	gitIn(t, d, "remote", "set-url", "origin", giteaURL)
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
	assert.Equal(t, 1, execs(t, ghDir))
}

func TestGiteaReview_TheAllowanceIsPerServer(t *testing.T) {
	steps := []step{twoLogins()}
	for i := range 6 {
		steps = append(steps, found(i+1)...)
	}
	steps = append(steps, twoLogins(), found(7)[0], found(7)[1])
	m, d, dir, clk := giteaModule(t, giteaURL, steps...)
	for range 6 {
		require.Equal(t, 200, asAdmin(m, context.Background()).Code)
		m.mu.Lock()
		clear(m.reviews) // the same branch again, without waiting out its minute
		m.mu.Unlock()
	}
	gitIn(t, d, "remote", "set-url", "origin", "git@ssh.example.invalid:o/r") // the same server by ssh
	rateLimited(t, asAdmin(m, context.Background()))
	assert.Equal(t, 13, execs(t, dir), "the list and 12 calls")
	assert.NoError(t, m.gate.admit(teaBase, 0), "over the allowance starts no pause")
	clk.add(61 * time.Second)
	assert.Equal(t, 200, asAdmin(m, context.Background()).Code)
}

func TestGiteaReview_ALimitWhileWaitingForASlotStartsNothing(t *testing.T) {
	m, _, dir, _ := giteaModule(t, giteaURL, twoLogins())
	for range maxGH {
		m.ghSem <- struct{}{}
	}
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- asAdmin(m, context.Background()) }()
	require.Eventually(t, func() bool { m.mu.Lock(); defer m.mu.Unlock(); return len(m.reviews) == 1 }, 10*time.Second, 5*time.Millisecond)
	m.gate.limited(teaBase, time.Hour)
	<-m.ghSem
	rateLimited(t, <-done)
	assert.Equal(t, 1, execs(t, dir))
}

// The pause starts when the 429 is read, not when its whole lookup is back.
func TestGiteaReview_A429StopsAnotherRunningLookupsNextCall(t *testing.T) {
	fifo := filepath.Join(t.TempDir(), "go")
	require.NoError(t, syscall.Mkfifo(fifo, 0o600))
	blocked := okJSON([]giteaPR{gpr(1, "main")})
	blocked.raw = "read x < " + fifo + "\nprintf '%s\\n' '" + blocked.out + "'"
	m, d, dir, _ := giteaModule(t, giteaURL, twoLogins(), blocked, answer(429, "slow down"))
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- asAdmin(m, context.Background()) }()
	require.Eventually(t, func() bool { return fileExists(filepath.Join(dir, "args.2")) }, 10*time.Second, 5*time.Millisecond)
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	rateLimited(t, asAdmin(m, context.Background()))
	release(t, fifo)
	rateLimited(t, <-first)
	assert.Equal(t, 3, execs(t, dir), "its status query did not start")
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func TestCached_ACallerThatLeftStartsNothing(t *testing.T) {
	m := newModule(fakePanes{}, &fakeWorker{})
	ctx, cancel := context.WithCancel(context.Background())
	m.now = func() time.Time { cancel(); return time.Unix(1_000_000, 0) } // it leaves while the lock is held
	_, err := m.cached(ctx, remoteInfo{provider: "github", owner: "o", repo: "r", branch: "b"}, "review", func() (any, error) { return nil, nil })
	assert.ErrorIs(t, err, context.Canceled)
	m.mu.Lock()
	defer m.mu.Unlock()
	assert.Empty(t, m.reviews)
}
