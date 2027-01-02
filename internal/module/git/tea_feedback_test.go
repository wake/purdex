package git

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type giteaC = map[string]any

func grev(id int, state string, comments int) map[string]any {
	return map[string]any{"id": id, "state": state, "comments_count": comments}
}

// gcom is one line comment; pos is its line on the new side, orig on the old one, minute when it was written.
func gcom(id int, path string, pos, orig, minute int, body string) giteaC {
	return giteaC{"id": id, "path": path, "position": pos, "original_position": orig, "body": body, "resolver": nil,
		"user": map[string]any{"login": "alice"}, "html_url": fmt.Sprintf("%s/o/r/pulls/1#issuecomment-%d", teaBase, id),
		"created_at": fmt.Sprintf("2027-01-01T10:%02d:00Z", minute)}
}

func resolved(c giteaC) giteaC {
	c["resolver"] = map[string]any{"login": "bob"}
	return c
}

// giteaFeedback is a module whose branch has pull request 1 with these checks; then are the answers after the pull request's two.
func giteaFeedback(t *testing.T, checks step, then ...step) (*Module, string, string, *clock) {
	t.Helper()
	steps := append([]step{twoLogins(), okJSON([]giteaPR{gpr(1, "main")}), checks}, then...)
	return giteaModule(t, giteaURL, steps...)
}

// threadsFrom is the feedback of one review that has these comments.
func threadsFrom(t *testing.T, cs ...giteaC) Feedback {
	t.Helper()
	m, _, _, _ := giteaFeedback(t, combined(), okJSON([]any{grev(9, "COMMENT", len(cs))}), okJSON(cs))
	return decode(t, askFeedback(m, context.Background()))
}

func bodies(th Thread) (out []string) {
	for _, c := range th.Comments {
		out = append(out, c.Body)
	}
	return out
}

func TestGiteaFeedback_Body(t *testing.T) {
	m, _, dir, _ := giteaFeedback(t, combined(gstatus("failure", "ci / lint", "/o/r/actions/runs/5"), gstatus("success", "ok", "")),
		okJSON([]any{grev(9, "REQUEST_CHANGES", 1)}), okJSON([]giteaC{gcom(3, "a.go", 7, 0, 0, "please fix")}))
	rec := askFeedback(m, context.Background())
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"provider":"gitea","pr":{"number":1,"url":"https://git.example.invalid/o/r/pulls/1"},
		"checks":[{"name":"ci / lint","url":"https://git.example.invalid/o/r/actions/runs/5","log":"","log_truncated":false}],"checks_omitted":0,
		"threads":[{"path":"a.go","line":7,"outdated":false,"url":"https://git.example.invalid/o/r/pulls/1#issuecomment-3",
		"comments":[{"author":"alice","body":"please fix","truncated":false}],"comments_omitted":0}],"threads_omitted":0}`, rec.Body.String())
	api := "api\n-i\n--login\nwork\n" + teaBase + "/api/v1/repos/o/r/pulls/1/reviews"
	assert.Equal(t, api+"?limit=50\n", readFile(t, dir, "args.4"))
	assert.Equal(t, api+"/9/comments\n", readFile(t, dir, "args.5"))
	assert.Equal(t, 5, execs(t, dir))
}

func TestGiteaFeedback_NoPRAndDetachedAreEmpty(t *testing.T) {
	const empty = `{"provider":"gitea","pr":null,"checks":[],"checks_omitted":0,"threads":[],"threads_omitted":0}`
	m, d, dir, _ := giteaModule(t, giteaURL, twoLogins(), okJSON([]giteaPR{}), okJSON([]giteaPR{}))
	assert.JSONEq(t, empty, askFeedback(m, context.Background()).Body.String())
	assert.Equal(t, 3, execs(t, dir), "the list and the two pull request queries")
	gitIn(t, d, "checkout", "-q", "--detach")
	assert.JSONEq(t, empty, askFeedback(m, context.Background()).Body.String())
	assert.Equal(t, 3, execs(t, dir))
}

func TestGiteaFeedback_Threads(t *testing.T) {
	t.Run("by path, side and line, each in the order written", func(t *testing.T) {
		f := threadsFrom(t,
			gcom(6, "a.go", 5, 0, 6, "new 2"),
			gcom(5, "a.go", 0, 5, 5, "old side, same number"),
			gcom(8, "b.go", 5, 0, 1, "other file"),
			gcom(4, "a.go", 5, 0, 4, "new 1"),
			gcom(3, "a.go", 0, 0, 7, "no line"),
			gcom(2, "c.go", 1, 0, 8, "same time, later id"),
			gcom(1, "c.go", 1, 0, 8, "same time, first id"),
		)
		require.Len(t, f.Threads, 5)
		var got []string
		for _, th := range f.Threads {
			assert.False(t, th.Outdated)
			got = append(got, fmt.Sprintf("%s:%d %s", th.Path, th.Line, strings.Join(bodies(th), "|")))
		}
		assert.Equal(t, []string{"b.go:5 other file", "a.go:5 new 1|new 2", "a.go:5 old side, same number", "a.go:0 no line",
			"c.go:1 same time, first id|same time, later id"}, got)
		assert.Equal(t, teaBase+"/o/r/pulls/1#issuecomment-4", f.Threads[1].URL, "the earliest one's")
	})
	t.Run("times are compared as times, not as text", func(t *testing.T) {
		early, late := gcom(2, "a.go", 1, 0, 0, "early"), gcom(1, "a.go", 1, 0, 0, "late")
		early["created_at"], late["created_at"] = "2027-01-01T12:00:00+08:00", "2027-01-01T05:00:00Z"
		assert.Equal(t, []string{"early", "late"}, bodies(threadsFrom(t, late, early).Threads[0]))
	})
	t.Run("only the first comment's resolver counts", func(t *testing.T) {
		f := threadsFrom(t,
			gcom(2, "done.go", 1, 0, 2, "ok"),
			resolved(gcom(1, "done.go", 1, 0, 1, "fix this")),
			resolved(gcom(4, "open.go", 1, 0, 4, "reply")),
			gcom(3, "open.go", 1, 0, 3, "still open"),
		)
		require.Len(t, f.Threads, 1)
		assert.Equal(t, "open.go", f.Threads[0].Path)
		assert.Equal(t, []string{"still open", "reply"}, bodies(f.Threads[0]))
	})
	t.Run("an author whose account is gone", func(t *testing.T) {
		c := gcom(1, "a.go", 1, 0, 0, "hi")
		c["user"] = nil
		assert.Equal(t, []Comment{{Body: "hi"}}, threadsFrom(t, c).Threads[0].Comments)
	})
	t.Run("limits", func(t *testing.T) {
		var cs []giteaC
		for i := 1; i <= 5; i++ {
			cs = append(cs, gcom(i, "a.go", 1, 0, i, fmt.Sprintf("c%d", i)))
		}
		cs[0]["body"] = strings.Repeat("é", 500)
		for i := 2; i <= 25; i++ {
			cs = append(cs, gcom(100+i, fmt.Sprintf("f%02d.go", i), 1, 0, 10+i, "x"))
		}
		f := threadsFrom(t, cs...)
		assert.Len(t, f.Threads, maxThreads)
		assert.Equal(t, 5, f.ThreadsOmitted)
		assert.Len(t, f.Threads[0].Comments, maxThreadComment)
		assert.Equal(t, 2, f.Threads[0].CommentsOmitted)
		assert.True(t, f.Threads[0].Comments[0].Truncated)
		assert.LessOrEqual(t, len(f.Threads[0].Comments[0].Body), maxBody)
	})
	t.Run("every string is cleaned", func(t *testing.T) {
		const bad = "\x1b[201~"
		c := gcom(1, "a/"+bad+"b\x00.go\n", 1, 0, 0, "body"+bad+"\x00 end\u202e")
		c["user"] = map[string]any{"login": "al" + bad + "ice\x00"}
		c["html_url"] = "https://x.example.invalid/" + bad
		m, _, _, _ := giteaFeedback(t, combined(gstatus("failure", "na"+bad+"me\x00", "javascript:x")),
			okJSON([]any{grev(9, "COMMENT", 1)}), okJSON([]giteaC{c}))
		rec := askFeedback(m, context.Background())
		f := decode(t, rec)
		for _, s := range []string{"\x1b", "\x00", "\u202e", "\\u001b", "\\u0000", "\\u202e"} {
			assert.NotContains(t, rec.Body.String(), s)
		}
		assert.Equal(t, Thread{Path: "a/b.go", Line: 1, Comments: []Comment{{Author: "alice", Body: "body end"}}}, f.Threads[0])
		assert.Equal(t, []FeedbackCheck{{Name: "name"}}, f.Checks)
	})
}

func TestGiteaFeedback_OnlyTheNewestFiveReviewsWithLineComments(t *testing.T) {
	reviews := []any{grev(3, "COMMENT", 1), grev(12, "APPROVED", 0), grev(8, "COMMENT", 1), grev(11, "PENDING", 2), grev(-1, "COMMENT", 1),
		grev(10, "COMMENT", 1), nil, grev(4, "COMMENT", 1), grev(9, "COMMENT", 1), grev(7, "REQUEST_CHANGES", 1)}
	then := []step{okJSON(reviews)}
	for _, id := range []int{10, 9, 8, 7, 4} { // the same line in each: they stay apart
		then = append(then, okJSON([]giteaC{gcom(id, "a.go", 1, 0, 60-id, fmt.Sprintf("r%d", id))}))
	}
	m, _, dir, _ := giteaFeedback(t, combined(), then...)
	f := decode(t, askFeedback(m, context.Background()))
	var got []string
	for _, th := range f.Threads {
		got = append(got, bodies(th)...)
	}
	assert.Equal(t, []string{"r10", "r9", "r8", "r7", "r4"}, got, "newest review first")
	assert.Zero(t, f.ThreadsOmitted, "a review not asked about is not counted")
	assert.Contains(t, readFile(t, dir, "args.9"), "/reviews/4/comments\n")
	assert.Equal(t, 9, execs(t, dir), "the list, the pull request's two, and six")
}

func TestGiteaFeedback_MoreThanTenFailingChecks(t *testing.T) {
	var cs []map[string]any
	for i := 1; i <= 12; i++ {
		cs = append(cs, gstatus("failure", fmt.Sprintf("c%02d", i), ""))
	}
	m, _, _, _ := giteaFeedback(t, combined(cs...), okJSON([]any{}))
	f := decode(t, askFeedback(m, context.Background()))
	assert.Len(t, f.Checks, maxFeedbackChecks)
	assert.Equal(t, 2, f.ChecksOmitted)
}

func TestGiteaFeedback_AnyFailureFailsTheWhole(t *testing.T) {
	two := okJSON([]any{grev(9, "COMMENT", 1), grev(8, "COMMENT", 1)})
	for name, then := range map[string][]step{
		"reviews null":           {answer(200, "null")},
		"reviews not a list":     {answer(200, `{"message":"x"}`)},
		"reviews 500":            {answer(500, "[]")},
		"comments null":          {two, answer(200, "null")},
		"comments not a list":    {two, answer(200, `{"message":"x"}`)},
		"comments 404":           {two, answer(404, "[]")},
		"the second comments":    {two, okJSON([]giteaC{}), answer(500, "x")},
		"a time that is no time": {two, answer(200, `[{"id":1,"created_at":"soon"}]`)},
		"a comment without time": {two, answer(200, `[{"id":1,"created_at":"2027-01-01T10:00:00Z","resolver":{}},{"id":2}]`)},
		"a comment's time null":  {two, answer(200, `[{"id":1,"created_at":null}]`)},
	} {
		t.Run(name, func(t *testing.T) {
			m, _, dir, _ := giteaFeedback(t, combined(), append(then, okJSON([]giteaC{}), okJSON([]giteaC{}))...)
			for range 2 {
				assert.Equal(t, "provider_failed", errCode(t, askFeedback(m, context.Background())))
			}
			assert.Equal(t, 3+len(then), execs(t, dir), "nothing after the failure, and it is cached")
		})
	}
}

func TestGiteaFeedback_A429StopsAndPauses(t *testing.T) {
	m, d, dir, _ := giteaFeedback(t, combined(), okJSON([]any{grev(9, "COMMENT", 1), grev(8, "COMMENT", 1)}),
		answer(429, "slow down", "Retry-After: 600"), okJSON([]giteaC{}))
	rateLimited(t, askFeedback(m, context.Background()))
	gitIn(t, d, "checkout", "-q", "-b", "b2")
	rateLimited(t, asAdmin(m, context.Background()))
	assert.Equal(t, 5, execs(t, dir))
}

func TestGiteaFeedback_TheAllowanceRunningOutPartWay(t *testing.T) {
	m, _, dir, _ := giteaFeedback(t, combined(), okJSON([]any{grev(9, "COMMENT", 1), grev(8, "COMMENT", 1)}), okJSON([]giteaC{}), okJSON([]giteaC{}))
	for range teaPerMinute - 4 { // pulls, status, reviews and one comments are left
		require.NoError(t, m.gate.admit(teaBase, teaPerMinute))
	}
	rateLimited(t, askFeedback(m, context.Background()))
	assert.Equal(t, 5, execs(t, dir))
}

func TestGiteaFeedback_TheWholeTimeStartsNoFurtherTea(t *testing.T) {
	m, _, _, _ := giteaFeedback(t, combined(), step{raw: "exec /bin/sleep 5"}, okJSON([]giteaC{}))
	m.tea.feedbackTotal = 300 * time.Millisecond
	before := teaStarts()
	assert.Equal(t, "provider_timeout", errCode(t, askFeedback(m, context.Background())))
	assert.EqualValues(t, 4, teaStarts()-before, "the login list, pulls, status, reviews: no comments")
}

func TestGiteaFeedback_CacheForSixtySecondsAndSharedWithReview(t *testing.T) {
	none := okJSON([]any{})
	m, _, dir, clk := giteaFeedback(t, combined(), none, twoLogins(), found(1)[0], found(1)[1], none)
	require.Equal(t, 200, asAdmin(m, context.Background()).Code) // the PR line asked first
	decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 4, execs(t, dir), "the pull request was not asked a second time")
	clk.add(59 * time.Second)
	decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 4, execs(t, dir))
	clk.add(2 * time.Second)
	decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 8, execs(t, dir), "expired: the login list, the pull request and the reviews again")
}

func TestGiteaFeedback_ChecksThatChangedAreNotServedFromTheCache(t *testing.T) {
	none := okJSON([]any{})
	m, _, dir, clk := giteaFeedback(t, combined(gstatus("failure", "lint", "")), none,
		twoLogins(), okJSON([]giteaPR{gpr(1, "main")}), combined(gstatus("success", "lint", "")), none)
	require.Equal(t, 200, asAdmin(m, context.Background()).Code)
	clk.add(59 * time.Second)
	assert.Len(t, decode(t, askFeedback(m, context.Background())).Checks, 1)
	clk.add(2 * time.Second) // the pull request has expired, that feedback has not
	assert.Empty(t, decode(t, askFeedback(m, context.Background())).Checks)
	assert.Equal(t, 8, execs(t, dir))
}

func TestGiteaFeedback_ChecksThatOnlyPassedSinceAreNoOtherLookup(t *testing.T) {
	m, _, dir, clk := giteaFeedback(t, combined(), okJSON([]any{}),
		twoLogins(), okJSON([]giteaPR{gpr(1, "main")}), combined(gstatus("success", "lint", "")))
	require.Equal(t, 200, asAdmin(m, context.Background()).Code)
	clk.add(59 * time.Second)
	decode(t, askFeedback(m, context.Background()))
	clk.add(2 * time.Second)
	decode(t, askFeedback(m, context.Background()))
	assert.Equal(t, 7, execs(t, dir), "the pull request again, not the reviews")
}

func TestGiteaFeedback_NoDeadlockBesideAReviewWithOneSlot(t *testing.T) {
	m, _, dir, _ := giteaFeedback(t, combined(), okJSON([]any{}))
	m.ghSem <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for _, ask := range []func(*Module, context.Context) *httptest.ResponseRecorder{asAdmin, askFeedback, askFeedback} {
		wg.Add(1)
		go func() { defer wg.Done(); assert.Equal(t, 200, ask(m, ctx).Code) }()
	}
	wg.Wait()
	assert.Equal(t, 4, execs(t, dir))
}

func TestGiteaFeedback_NothingSecretOrExternalInTheLogOrTheError(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	const secret = "FAKE-TOKEN-do-not-leak"
	cookie := "Set-Cookie: " + secret
	one := okJSON([]any{grev(9, "COMMENT", 1), grev(8, "COMMENT", 1)})
	one.errOut += "\n" + cookie
	first := okJSON([]giteaC{gcom(1, "FAKE-PATH.go", 1, 0, 0, "FAKE-COMMENT")})
	m, _, _, _ := giteaFeedback(t, combined(), one, first, answer(500, secret, cookie))
	rec := askFeedback(m, context.Background())
	assert.Equal(t, "provider_failed", errCode(t, rec))
	assert.NotContains(t, rec.Body.String(), "FAKE")
	m, _, _, _ = giteaFeedback(t, combined(), one, first, okJSON([]giteaC{}))
	rec = askFeedback(m, context.Background())
	require.Equal(t, 200, rec.Code)
	assert.NotContains(t, rec.Body.String(), secret)
	assert.NotContains(t, buf.String(), "FAKE")
	assert.Contains(t, buf.String(), "[tea] comments:", "the classification is logged")
}
