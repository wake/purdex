package git

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
)

const feedbackURL = reviewURL + "/feedback"

func askFeedback(m *Module, ctx context.Context) *httptest.ResponseRecorder {
	return m.do(devices.WithAdmin(ctx), feedbackURL)
}

func jobLink(id int) string { return fmt.Sprintf("https://github.com/o/r/actions/runs/5/job/%d", id) }

func failRun(name, url string) map[string]any {
	r := run(name, "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z")
	r["detailsUrl"] = url
	return r
}

func failPR(n int, checks ...map[string]any) step { return step{out: prJSON(pr(n, "OPEN", checks...))} }

func oneThread() step {
	return step{out: threadsJSON(node(false, false, "a.go", 3, 3, 1, cmt("alice", "please fix", "https://github.com/o/r/pull/1#discussion_r1")))}
}

func logStep(text string) step {
	return step{out: logLine("Run", text) + "\n" + logLine("Run", "##[error]exit 1") + "\n" + logLine("UNKNOWN STEP", "cleanup")}
}

func decode(t *testing.T, rec *httptest.ResponseRecorder) Feedback {
	t.Helper()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var f Feedback
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &f))
	return f
}

func TestFeedback_Body(t *testing.T) {
	m, _, ghDir, _ := reviewModule(t,
		failPR(1, failRun("lint", jobLink(77)), failRun("external", "https://ci.example/x")),
		oneThread(), logStep("x.go:1: unused"))
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, "github", f.Provider)
	assert.Equal(t, &FeedbackPR{Number: 1, URL: "https://github.com/o/r/pull/1"}, f.PR)
	require.Len(t, f.Checks, 2)
	assert.Equal(t, FeedbackCheck{Name: "ci / lint", URL: jobLink(77), Log: "x.go:1: unused\n##[error]exit 1", LogTruncated: false}, f.Checks[0])
	assert.Equal(t, FeedbackCheck{Name: "ci / external", URL: "https://ci.example/x"}, f.Checks[1], "no Actions job: name and link only")
	require.Len(t, f.Threads, 1)
	assert.Equal(t, "please fix", f.Threads[0].Comments[0].Body)
	assert.Equal(t, 3, execs(t, ghDir), "pr list, threads, one log")
	assert.Equal(t, "api\ngraphql\n-f\nquery="+threadsQuery+"\n-f\nowner=o\n-f\nname=r\n-F\nnumber=1\n", readFile(t, ghDir, "args.2"))
	assert.Equal(t, "run\nview\n-R\no/r\n--job\n77\n--log-failed\n", readFile(t, ghDir, "args.3"))
}

func TestFeedback_NoPRAndDetachedAreEmpty(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t, step{out: "[]"}, step{out: "[]"})
	rec := askFeedback(m, context.Background())
	assert.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `{"provider":"github","pr":null,"checks":[],"checks_omitted":0,"threads":[],"threads_omitted":0}`, rec.Body.String())
	assert.Equal(t, 2, execs(t, ghDir), "only the two pr list queries")
	gitIn(t, d, "checkout", "-q", "--detach")
	assert.JSONEq(t, `{"provider":"github","pr":null,"checks":[],"checks_omitted":0,"threads":[],"threads_omitted":0}`, askFeedback(m, context.Background()).Body.String())
	assert.Equal(t, 2, execs(t, ghDir))
}

func TestFeedback_CacheForSixtySecondsAndSharedWithReview(t *testing.T) {
	m, _, ghDir, clk := reviewModule(t, failPR(1), oneThread(), failPR(2), oneThread())
	require.Equal(t, 200, asAdmin(m, context.Background()).Code) // the PR line asked first
	decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 2, execs(t, ghDir), "the pull request was not asked a second time")
	clk.add(59 * time.Second)
	askFeedback(m, context.Background())
	assert.Equal(t, 2, execs(t, ghDir), "inside the 60 seconds")
	clk.add(2 * time.Second)
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 4, execs(t, ghDir), "expired: both asked again")
	assert.Equal(t, 2, f.PR.Number)
}

func TestFeedback_AReviewAndAFeedbackAtOnceAskThePullRequestOnce(t *testing.T) {
	blocked, fifo := blockingGH(t)
	m, _, ghDir, _ := reviewModule(t, blocked, oneThread())
	recs := make(chan *httptest.ResponseRecorder, 2)
	go func() { recs <- asAdmin(m, context.Background()) }()
	waitStarted(t, ghDir)
	go func() { recs <- askFeedback(m, context.Background()) }()
	require.Eventually(t, func() bool { m.mu.Lock(); defer m.mu.Unlock(); return len(m.reviews) == 1 }, 10*time.Second, 5*time.Millisecond)
	release(t, fifo)
	for range 2 {
		assert.Equal(t, 200, (<-recs).Code)
	}
	assert.Equal(t, 2, execs(t, ghDir), "one pr list, one threads")
	assert.NoFileExists(t, filepath.Join(ghDir, "args.3"))
}

func TestFeedback_ConcurrentAsksRunOnce(t *testing.T) {
	m, _, ghDir, _ := reviewModule(t, failPR(1), oneThread())
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() { defer wg.Done(); assert.Equal(t, 200, askFeedback(m, context.Background()).Code) }()
	}
	wg.Wait()
	assert.Equal(t, 2, execs(t, ghDir))
}

func TestFeedback_NoDeadlockWhenSlotsAreScarce(t *testing.T) {
	t.Run("one slot left", func(t *testing.T) {
		m, _, ghDir, _ := reviewModule(t, failPR(1), oneThread())
		m.ghSem <- struct{}{}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		var wg sync.WaitGroup
		for range 3 {
			wg.Add(1)
			go func() { defer wg.Done(); assert.Equal(t, 200, askFeedback(m, ctx).Code) }()
		}
		wg.Wait()
		assert.Equal(t, 2, execs(t, ghDir))
	})
	t.Run("none left: busy at once, nothing waits for another slot", func(t *testing.T) {
		m, _, ghDir, _ := reviewModule(t, failPR(1), oneThread())
		m.ghWait = 30 * time.Millisecond
		for range maxGH {
			m.ghSem <- struct{}{}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		recs := make(chan *httptest.ResponseRecorder, 2)
		for range 2 {
			go func() { recs <- askFeedback(m, ctx) }()
		}
		for range 2 {
			assert.Equal(t, "busy", errCode(t, <-recs))
		}
		assert.Equal(t, 0, execs(t, ghDir))
	})
	t.Run("the slot is taken after the pull request is known", func(t *testing.T) {
		// the pr list is cached; with every slot taken feedback is busy, and it never held one while waiting for another
		m, _, _, _ := reviewModule(t, failPR(1), oneThread())
		require.Equal(t, 200, asAdmin(m, context.Background()).Code)
		m.ghWait = 30 * time.Millisecond
		for range maxGH {
			m.ghSem <- struct{}{}
		}
		assert.Equal(t, "busy", errCode(t, askFeedback(m, context.Background())))
		for range maxGH {
			<-m.ghSem
		}
		assert.Equal(t, 200, askFeedback(m, context.Background()).Code, "busy was not remembered")
	})
}

func TestFeedback_MoreThanTenFailingChecks(t *testing.T) {
	var cs []map[string]any
	steps := []step{{}, oneThread()}
	for i := 1; i <= 12; i++ {
		cs = append(cs, failRun(fmt.Sprintf("c%02d", i), jobLink(100+i)))
		steps = append(steps, logStep(fmt.Sprintf("log %d", i)))
	}
	steps[0] = failPR(1, cs...)
	m, _, ghDir, _ := reviewModule(t, steps...)
	f := decode(t, askFeedback(m, context.Background()))
	require.Len(t, f.Checks, 10)
	assert.Equal(t, 2, f.ChecksOmitted)
	assert.Equal(t, "ci / c01", f.Checks[0].Name)
	for i, c := range f.Checks {
		assert.Equal(t, i < 3, c.Log != "", "only the first three have a log: %d", i)
	}
	assert.Equal(t, 5, execs(t, ghDir), "pr list, threads, three logs")
	assert.LessOrEqual(t, execs(t, ghDir), 6)
	assert.Contains(t, readFile(t, ghDir, "args.5"), "--job\n103\n")
}

func TestFeedback_TheLogsOfTheFirstThreeWithAJobSkipOthersWithout(t *testing.T) {
	m, _, ghDir, _ := reviewModule(t, failPR(1, failRun("a", "https://ci.example/a"), failRun("b", jobLink(2)), failRun("c", "https://github.com/x/y/actions/runs/1/job/9"), failRun("d", jobLink(4))),
		oneThread(), logStep("b"), logStep("d"))
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, []bool{false, true, false, true}, []bool{f.Checks[0].Log != "", f.Checks[1].Log != "", f.Checks[2].Log != "", f.Checks[3].Log != ""})
	assert.Equal(t, 4, execs(t, ghDir))
}

func TestFeedback_ALogThatCannotBeHadDoesNotFailTheRest(t *testing.T) {
	m, _, _, _ := reviewModule(t, failPR(1, failRun("a", jobLink(1)), failRun("b", jobLink(2))), oneThread(),
		step{code: 1, errOut: "log not found"}, logStep("b"))
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, "", f.Checks[0].Log)
	assert.NotEmpty(t, f.Checks[1].Log)
	assert.Len(t, f.Threads, 1)
}

func TestFeedback_TheLogsShareTwentySeconds(t *testing.T) {
	m, _, _, _ := reviewModule(t, failPR(1, failRun("a", jobLink(1)), failRun("b", jobLink(2))), oneThread(),
		step{raw: "exec /bin/sleep 5"}, logStep("b"))
	before := ghStarts()
	m.gh.logBudget = 300 * time.Millisecond
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, "", f.Checks[0].Log)
	assert.Equal(t, "", f.Checks[1].Log, "the budget is gone: the second is not fetched")
	assert.Len(t, f.Threads, 1)
	assert.EqualValues(t, 3, ghStarts()-before, "pr list, threads, the first log")
}

func TestFeedback_ARateLimitInALogFailsTheRequestAndStartsThePause(t *testing.T) {
	m, d, ghDir, _ := reviewModule(t, failPR(1, failRun("a", jobLink(1))), oneThread(), step{code: 1, errOut: "API rate limit exceeded"}, okPR(9))
	assert.Equal(t, "rate_limited", errCode(t, askFeedback(m, context.Background())))
	assert.Equal(t, "rate_limited", errCode(t, askFeedback(m, context.Background())), "cached too")
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	assert.Equal(t, "rate_limited", errCode(t, asAdmin(m, context.Background())), "the PR line is paused with it")
	assert.Equal(t, 3, execs(t, ghDir))
}

func TestFeedback_ErrorsAreAnsweredAndCached(t *testing.T) {
	for name, tc := range map[string]struct {
		s    step
		code string
	}{
		"unauthenticated": {step{code: 4, errOut: "FAKE-TOKEN-do-not-leak"}, "cli_unauthenticated"},
		"failed":          {step{out: `{"data":{"repository":{"pullRequest":null}},"errors":[{"message":"x"}]}`, code: 1, errOut: "gh: Could not resolve"}, "provider_failed"},
	} {
		t.Run(name, func(t *testing.T) {
			m, _, ghDir, _ := reviewModule(t, failPR(1), tc.s)
			for range 2 {
				rec := askFeedback(m, context.Background())
				assert.Equal(t, tc.code, errCode(t, rec))
				assert.NotContains(t, rec.Body.String(), "FAKE-TOKEN")
			}
			assert.Equal(t, 2, execs(t, ghDir))
		})
	}
	t.Run("pr lookup fails", func(t *testing.T) {
		m, _, _, _ := reviewModule(t, step{code: 1, errOut: "boom"})
		assert.Equal(t, "provider_failed", errCode(t, askFeedback(m, context.Background())))
	})
	t.Run("unsupported origin", func(t *testing.T) {
		m, d, _, _ := reviewModule(t)
		gitIn(t, d, "remote", "set-url", "origin", "https://gitlab.example/o/r")
		rec := askFeedback(m, context.Background())
		assert.Equal(t, 404, rec.Code)
		assert.Equal(t, "remote_unsupported", errCode(t, rec))
	})
}

func TestFeedback_AdminOnlyAndAddressing(t *testing.T) {
	m, _, ghDir, _ := reviewModule(t, failPR(1))
	for name, ctx := range map[string]context.Context{
		"no mark (a ticket)": context.Background(),
		"device":             devices.WithPrincipal(context.Background(), devices.Principal{ID: "d_aaaaaaaaaaaa"}),
		"device with admin":  devices.WithAdmin(devices.WithPrincipal(context.Background(), devices.Principal{ID: "d_aaaaaaaaaaaa"})),
		"another host":       middleware.WithPrincipal(devices.WithAdmin(context.Background()), middleware.Principal{Kind: middleware.PrincipalHost}),
	} {
		rec := m.do(ctx, feedbackURL)
		assert.Equal(t, 403, rec.Code, name)
		assert.Equal(t, "forbidden", errCode(t, rec), name)
	}
	assert.Equal(t, 0, execs(t, ghDir))
	assert.Equal(t, "provider_unsupported", errCode(t, m.do(devices.WithAdmin(context.Background()), "/api/conversations/codex/"+sid+"/git/review/feedback")))
	assert.Equal(t, "bad_session_id", errCode(t, m.do(devices.WithAdmin(context.Background()), "/api/conversations/claude/x/git/review/feedback")))
	m.panes = fakePanes{}
	assert.Equal(t, "session_not_live", errCode(t, askFeedback(m, context.Background())))
}

func TestFeedback_EveryFieldIsCleaned(t *testing.T) {
	const bad = "\x1b[201~"
	p := pr(1, "OPEN", failRun("na"+bad+"me\x00", jobLink(1)), failRun("u", "https://x/"+bad))
	p["url"] = "https://github.com/o/r/pull/1/" + bad
	m, _, _, _ := reviewModule(t, step{out: prJSON(p)}, oneThread(), step{raw: `printf 'job\tstep\t2026-12-11T18:14:29Z lo\033[201~g\000end\n'`})
	rec := askFeedback(m, context.Background())
	f := decode(t, rec)
	for _, s := range []string{"\x1b", "\x00", "\\u001b", "\\u0000"} {
		assert.NotContains(t, rec.Body.String(), s)
	}
	assert.Equal(t, "ci / name", f.Checks[0].Name)
	assert.Equal(t, "logend", f.Checks[0].Log)
	assert.Equal(t, "", f.Checks[1].URL)
	assert.Equal(t, "", f.PR.URL)
	wide := strings.Repeat("世", 300) // the PR line keeps 200 characters of a name: 590 bytes here
	m, _, _, _ = reviewModule(t, step{out: prJSON(pr(1, "OPEN", failRun(wide, "https://ci.example/x")))}, oneThread())
	assert.Equal(t, "ci / "+strings.Repeat("世", 65), decode(t, askFeedback(m, context.Background())).Checks[0].Name, "200 bytes, on a character boundary")
}

func TestFeedback_ALongLogIsMarkedAsCut(t *testing.T) {
	var lines []string
	for i := range 40 {
		lines = append(lines, logLine("Run", fmt.Sprintf("line %d", i)))
	}
	m, _, _, _ := reviewModule(t, failPR(1, failRun("a", jobLink(1))), oneThread(), step{out: strings.Join(lines, "\n")})
	f := decode(t, askFeedback(m, context.Background()))
	assert.True(t, f.Checks[0].LogTruncated)
	assert.Equal(t, 30, strings.Count(f.Checks[0].Log, "\n")+1)
}

func TestFeedback_WhatIsLeftOutIsCountedFromAllThatFailed(t *testing.T) {
	var cs []map[string]any
	for i := 1; i <= 60; i++ {
		cs = append(cs, failRun(fmt.Sprintf("c%02d", i), "https://ci.example/x"))
	}
	m, _, _, _ := reviewModule(t, failPR(1, cs...), oneThread())
	f := decode(t, askFeedback(m, context.Background()))
	assert.Len(t, f.Checks, 10)
	assert.Equal(t, 50, f.ChecksOmitted, "60 failed; the PR line itself lists 50 of them at most")
}

func TestFeedback_ANewPullRequestOfTheBranchIsNotAnsweredWithTheOldOnes(t *testing.T) {
	m, _, ghDir, clk := reviewModule(t, failPR(1), oneThread(), failPR(2), step{out: threadsJSON()})
	require.Equal(t, 200, asAdmin(m, context.Background()).Code)
	clk.add(30 * time.Second)
	assert.Equal(t, 1, decode(t, askFeedback(m, context.Background())).PR.Number)
	clk.add(31 * time.Second) // the PR line's answer has run out, the feedback's has 29 seconds left
	f := decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 2, f.PR.Number)
	assert.Empty(t, f.Threads)
	assert.Equal(t, 4, execs(t, ghDir))
	assert.Contains(t, readFile(t, ghDir, "args.4"), "number=2\n")
}

func TestFeedback_SurvivesTheCallerThatStartedItLeaving(t *testing.T) {
	fifo := filepath.Join(t.TempDir(), "go")
	require.NoError(t, syscall.Mkfifo(fifo, 0o600))
	m, _, ghDir, _ := reviewModule(t, failPR(1), step{raw: "read x < " + fifo + "\nprintf '%s\\n' '" + threadsJSON() + "'"})
	ctx1, cancel1 := context.WithCancel(context.Background())
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- askFeedback(m, ctx1) }()
	require.Eventually(t, func() bool { _, err := os.Stat(filepath.Join(ghDir, "args.2")); return err == nil }, 10*time.Second, 5*time.Millisecond)
	cancel1()
	assert.Empty(t, (<-first).Body.String(), "the one that left is answered nothing")
	second := make(chan *httptest.ResponseRecorder, 1)
	go func() { second <- askFeedback(m, context.Background()) }()
	var f *os.File
	require.Eventually(t, func() bool { // without O_NONBLOCK this would wait for ever on a gh that was stopped
		var err error
		f, err = os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0)
		return err == nil
	}, 3*time.Second, 5*time.Millisecond, "the gh the first caller started is still running")
	f.WriteString("go\n")
	f.Close()
	assert.Equal(t, 1, decode(t, <-second).PR.Number)
	assert.Equal(t, 2, execs(t, ghDir), "the same run answered")
}

func TestFeedback_NoExternalContentInTheDaemonLog(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	hostile := step{out: threadsJSON(node(false, false, "a.go", 1, 1, 1, cmt("alice", "FAKE-COMMENT-body", "")))}
	m, _, _, _ := reviewModule(t, failPR(1, failRun("a", jobLink(1)), failRun("b", jobLink(2))), hostile,
		logStep("FAKE-LOG-text FAKE-TOKEN-do-not-leak"), step{code: 1, errOut: "FAKE-STDERR FAKE-TOKEN-do-not-leak"})
	require.Equal(t, 200, askFeedback(m, context.Background()).Code)
	for _, s := range []string{"FAKE-COMMENT", "FAKE-LOG", "FAKE-STDERR", "FAKE-TOKEN"} {
		assert.NotContains(t, buf.String(), s)
	}
	m, _, _, _ = reviewModule(t, failPR(1), step{code: 1, errOut: "FAKE-STDERR FAKE-TOKEN-do-not-leak", out: "FAKE-LOG"})
	assert.Equal(t, "provider_failed", errCode(t, askFeedback(m, context.Background())))
	for _, s := range []string{"FAKE-LOG", "FAKE-STDERR", "FAKE-TOKEN"} {
		assert.NotContains(t, buf.String(), s)
	}
	assert.NotEmpty(t, buf.String(), "the classification is logged")
}
