package git

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/execstat"
)

const (
	teaBase = "https://git.example.invalid"
	testSHA = "0123456789abcdef0123456789abcdef01234567"
)

var workLogin = teaLogin{name: "work", base: teaBase, url: teaBase}

// answer is one `tea api -i`: the status line and headers on stderr, the body on stdout, exit 0 whatever the status.
func answer(status int, body string, headers ...string) step {
	return step{errOut: strings.Join(append([]string{fmt.Sprintf("HTTP/1.1 %d %s", status, http.StatusText(status))}, headers...), "\n"), out: body}
}

func okJSON(v any) step {
	b, _ := json.Marshal(v)
	return answer(200, string(b))
}

type giteaPR = map[string]any

func gpr(n int, branch string) giteaPR {
	return giteaPR{"number": n, "html_url": fmt.Sprintf("%s/o/r/pulls/%d", teaBase, n), "title": "t", "state": "open", "merged": false, "draft": false,
		"head": map[string]any{"ref": branch, "sha": testSHA, "repo_id": 7}, "base": map[string]any{"ref": "main", "sha": testSHA, "repo_id": 7}}
}

func gstatus(st, name, url string) map[string]any {
	return map[string]any{"status": st, "context": name, "target_url": url}
}

func combined(statuses ...map[string]any) step {
	return okJSON(map[string]any{"state": "pending", "total_count": len(statuses), "statuses": statuses})
}

func teaFake(t *testing.T, steps ...step) (*teaRunner, string) {
	t.Helper()
	bin, dir := fakeGH(t, steps...)
	return &teaRunner{bin: bin, now: time.Now}, dir
}

func teaReview(tr *teaRunner) (*Review, error) {
	return tr.review(context.Background(), workLogin, "o", "r", "feat/a b")
}

func teaStarts() (n int64) {
	for _, s := range execstat.Tags() {
		if strings.HasPrefix(s.Name, "tea.") {
			n += s.Total
		}
	}
	return n
}

func TestTea_ArgsEnvAndDir(t *testing.T) {
	t.Setenv("GITEA_TOKEN", "FAKE-TOKEN-do-not-leak")
	t.Setenv("GITEA_SERVER_URL", "https://evil.example.invalid")
	tr, dir := teaFake(t, okJSON([]giteaPR{gpr(4, "feat/a b")}), combined())
	got, err := teaReview(tr)
	require.NoError(t, err)
	assert.Equal(t, "gitea", got.Provider)
	assert.Equal(t, PR{Number: 4, URL: teaBase + "/o/r/pulls/4", Title: "t", State: "open"}, *got.PR)
	assert.Equal(t, "api\n-i\n--login\nwork\n"+teaBase+"/api/v1/repos/o/r/pulls?state=open&limit=50&head=feat%2Fa+b\n", readFile(t, dir, "args.1"))
	assert.Equal(t, "api\n-i\n--login\nwork\n"+teaBase+"/api/v1/repos/o/r/commits/"+testSHA+"/status?limit=50\n", readFile(t, dir, "args.2"))
	env := "\n" + readFile(t, dir, "env.1")
	assert.NotContains(t, env, "\nGITEA_")
	assert.Contains(t, env, "\nNO_COLOR=1\n")
	assert.Equal(t, "/\n", readFile(t, dir, "pwd.1"))
}

func TestTea_Errors(t *testing.T) {
	big := "/bin/dd if=/dev/zero bs=1048576 count=9 2>/dev/null"
	over := func(status int) step {
		s := answer(status, "")
		s.raw = big
		return s
	}
	exit := func(s step) step { s.code = 1; return s }
	cases := []struct {
		name string
		s    step
		want error
	}{
		{"401", answer(401, `{"message":"no"}`), errCLIUnauthenticated},
		{"403", answer(403, `{"message":"no"}`), errProviderFailed},
		{"404", answer(404, `{"message":"no"}`), errProviderFailed},
		{"500", answer(500, "[]"), errProviderFailed},
		{"302", answer(302, "[]"), errProviderFailed},
		{"429 with an HTML body", answer(429, "<html>slow down</html>"), errRateLimited},
		{"429 and exit 1", exit(answer(429, "[]")), errRateLimited},
		{"429 over the output limit", over(429), errRateLimited},
		{"over the output limit", over(200), errProviderFailed},
		{"exit 1", exit(answer(200, "[]")), errProviderFailed},
		{"no status line", step{out: "[]"}, errProviderFailed},
		{"not json", answer(200, "<html></html>"), errProviderFailed},
		{"not an array", answer(200, `{"message":"x"}`), errProviderFailed},
		{"null", answer(200, "null"), errProviderFailed},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tr, _ := teaFake(t, c.s, okJSON([]giteaPR{})) // a failure taken for "no pull request" would go on and succeed
			_, err := teaReview(tr)
			assert.ErrorIs(t, err, c.want)
		})
	}
	t.Run("a 429 already read counts though the process then hangs", func(t *testing.T) {
		s := answer(429, "", "Retry-After: 600")
		s.raw = "exec /bin/sleep 20"
		tr, _ := teaFake(t, s)
		tr.timeout = 2 * time.Second
		var paused time.Duration
		tr.limited = func(_ string, d time.Duration) { paused = d }
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errRateLimited)
		assert.Equal(t, 10*time.Minute, paused)
	})
	t.Run("a status answer without its count", func(t *testing.T) {
		tr, _ := teaFake(t, okJSON([]giteaPR{gpr(4, "feat/a b")}), answer(200, `{"message":"upstream unavailable"}`))
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errProviderFailed)
	})
	t.Run("the last status line counts", func(t *testing.T) {
		s := okJSON([]giteaPR{})
		s.errOut = "NOTE: a hint of tea, HTTP/1.1 500\nHTTP/1.1 301 Moved\nLocation: /x\n" + s.errOut
		tr, _ := teaFake(t, s, okJSON([]giteaPR{}))
		_, err := teaReview(tr)
		assert.NoError(t, err)
	})
	t.Run("timeout", func(t *testing.T) {
		tr, _ := teaFake(t, step{raw: "exec /bin/sleep 5"})
		tr.timeout = 300 * time.Millisecond
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errProviderTimeout)
	})
	t.Run("the whole lookup's time starts no further tea", func(t *testing.T) {
		tr, _ := teaFake(t, step{raw: "exec /bin/sleep 5"}, okJSON([]giteaPR{}))
		tr.total = 300 * time.Millisecond
		before := teaStarts()
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errProviderTimeout)
		assert.EqualValues(t, 1, teaStarts()-before)

		ctx, cancel := context.WithDeadline(context.Background(), time.Unix(0, 0))
		defer cancel()
		asked := 0
		tr.admit = func(string) error { asked++; return nil }
		assert.ErrorIs(t, tr.get(ctx, workLogin, "tea.pulls", "x", &[]giteaPR{}), errProviderTimeout)
		assert.EqualValues(t, 1, teaStarts()-before)
		assert.Zero(t, asked, "no allowance is spent on a call that does not start")
	})
	t.Run("missing", func(t *testing.T) {
		tr := &teaRunner{bin: filepath.Join(t.TempDir(), "nope"), now: time.Now}
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errRemoteUnsupported)
	})
	t.Run("caller gone", func(t *testing.T) {
		tr, _ := teaFake(t, step{raw: "exec /bin/sleep 5"})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := tr.review(ctx, workLogin, "o", "r", "b")
		assert.ErrorIs(t, err, context.Canceled)
	})
	t.Run("not admitted: nothing starts", func(t *testing.T) {
		tr, dir := teaFake(t)
		tr.admit = func(server string) error {
			assert.Equal(t, teaBase, server)
			return errRateLimited
		}
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errRateLimited)
		assert.Equal(t, 0, execs(t, dir))
	})
}

func TestTea_RetryAfter(t *testing.T) {
	now := time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC)
	cases := []struct {
		name    string
		headers []string
		want    time.Duration
	}{
		{"seconds", []string{"Retry-After: 120"}, 2 * time.Minute},
		{"lower case", []string{"retry-after: 90"}, 90 * time.Second},
		{"a date", []string{"Retry-After: " + now.Add(5*time.Minute).Format(http.TimeFormat)}, 5 * time.Minute},
		{"too small", []string{"Retry-After: 1"}, time.Minute},
		{"a date gone by", []string{"Retry-After: " + now.Add(-time.Hour).Format(http.TimeFormat)}, time.Minute},
		{"too big", []string{"Retry-After: 86400"}, time.Hour},
		{"past any integer", []string{"Retry-After: 99999999999999999999999"}, time.Hour},
		{"none", nil, 15 * time.Minute},
		{"nonsense", []string{"Retry-After: soon"}, 15 * time.Minute},
		{"after more than 500 bytes of headers", []string{"X-Pad: " + strings.Repeat("a", 2000), "Retry-After: 120"}, 2 * time.Minute},
		{"cut off by the limit", []string{"X-Pad: " + strings.Repeat("a", 17<<10), "Retry-After: 120"}, 15 * time.Minute},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tr, _ := teaFake(t, answer(429, "slow down", c.headers...))
			tr.now = func() time.Time { return now }
			var got []time.Duration
			tr.limited = func(server string, d time.Duration) {
				assert.Equal(t, teaBase, server)
				got = append(got, d)
			}
			_, err := teaReview(tr)
			require.ErrorIs(t, err, errRateLimited)
			assert.Equal(t, []time.Duration{c.want}, got)
		})
	}
}

func TestTea_OpenFirstThenAll(t *testing.T) {
	const branch = "feat/a b"
	t.Run("the newest of this branch in this repository", func(t *testing.T) {
		other := gpr(90, "another")
		fork := gpr(80, branch)
		fork["head"].(map[string]any)["repo_id"] = 8
		none := gpr(70, branch)
		none["head"].(map[string]any)["repo_id"] = 0
		none["base"].(map[string]any)["repo_id"] = 0
		gone := gpr(60, branch)
		gone["head"] = nil
		negative := gpr(-1, branch)
		draft := gpr(7, branch)
		draft["draft"] = true
		tr, dir := teaFake(t, okJSON([]any{gpr(3, branch), other, fork, none, gone, negative, nil, map[string]any{}, draft}), combined())
		got, err := teaReview(tr)
		require.NoError(t, err)
		assert.Equal(t, 7, got.PR.Number)
		assert.True(t, got.PR.Draft)
		assert.Contains(t, readFile(t, dir, "args.2"), "/commits/", "no `all` query")
	})
	t.Run("none open: asks for all", func(t *testing.T) {
		merged, closed := gpr(5, branch), gpr(4, branch)
		merged["state"], merged["merged"] = "closed", true
		closed["state"] = "closed"
		tr, dir := teaFake(t, okJSON([]giteaPR{}), okJSON([]giteaPR{closed, merged}), combined())
		got, err := teaReview(tr)
		require.NoError(t, err)
		assert.Equal(t, "merged", got.PR.State)
		assert.Contains(t, readFile(t, dir, "args.2"), "repos/o/r/pulls?state=all&sort=recentupdate&limit=50&head=feat%2Fa+b\n")
		tr, _ = teaFake(t, okJSON([]giteaPR{}), okJSON([]giteaPR{closed}), combined())
		got, err = teaReview(tr)
		require.NoError(t, err)
		assert.Equal(t, "closed", got.PR.State)
	})
	t.Run("none at all", func(t *testing.T) {
		tr, dir := teaFake(t, okJSON([]giteaPR{}), okJSON([]giteaPR{}))
		got, err := teaReview(tr)
		require.NoError(t, err)
		assert.Equal(t, &Review{Provider: "gitea"}, got)
		assert.Equal(t, 2, execs(t, dir))
	})
	t.Run("a sha that is not one is never put in a path", func(t *testing.T) {
		p := gpr(1, branch)
		p["head"].(map[string]any)["sha"] = "../../x"
		tr, dir := teaFake(t, okJSON([]giteaPR{p}))
		_, err := teaReview(tr)
		assert.ErrorIs(t, err, errProviderFailed)
		assert.Equal(t, 1, execs(t, dir))
	})
	t.Run("the status query failing fails the whole", func(t *testing.T) {
		for _, s := range []step{answer(500, "x"), answer(200, "null"), answer(200, "[]")} {
			tr, _ := teaFake(t, okJSON([]giteaPR{gpr(1, branch)}), s)
			_, err := teaReview(tr)
			assert.ErrorIs(t, err, errProviderFailed)
		}
	})
}

func TestTea_Checks(t *testing.T) {
	of := func(t *testing.T, s step) *Checks {
		tr, _ := teaFake(t, okJSON([]giteaPR{gpr(1, "feat/a b")}), s)
		got, err := teaReview(tr)
		require.NoError(t, err)
		return got.Checks
	}
	t.Run("classes", func(t *testing.T) {
		got := of(t, combined(gstatus("success", "a", ""), gstatus("pending", "b", ""), gstatus("running", "c", ""),
			gstatus("failure", "d", "/o/r/actions/runs/1"), gstatus("error", "e", teaBase+"/x"), gstatus("warning", "f", "//evil.example.invalid/x"),
			gstatus("skipped", "g", ""), gstatus("who knows", "h", "")))
		assert.Equal(t, Checks{Passed: 1, Pending: 2, Failed: 3, Failing: []FailedCheck{
			{Name: "d", URL: teaBase + "/o/r/actions/runs/1"}, {Name: "e", URL: teaBase + "/x"}, {Name: "f", URL: ""},
		}}, *got)
	})
	t.Run("links", func(t *testing.T) {
		bad := []string{"http://ci.example.invalid/x", "javascript:alert(1)", "https://u:FAKE-TOKEN-do-not-leak@ci.example.invalid/x", "relative/x", ""}
		var ss []map[string]any
		for _, u := range bad {
			ss = append(ss, gstatus("failure", "n\x1b[31m\nx", u))
		}
		got := of(t, combined(ss...))
		for i, f := range got.Failing {
			assert.Equal(t, FailedCheck{Name: "nx"}, f, bad[i])
		}
	})
	t.Run("a relative link goes to the login's host, not its path", func(t *testing.T) {
		tr, _ := teaFake(t, okJSON([]giteaPR{gpr(1, "b")}), combined(gstatus("failure", "a", "/git/o/r")))
		got, err := tr.review(context.Background(), teaLogin{name: "work", base: teaBase + ":8443/git", url: teaBase + ":8443/git"}, "o", "r", "b")
		require.NoError(t, err)
		assert.Equal(t, teaBase+":8443/git/o/r", got.Checks.Failing[0].URL)
	})
	t.Run("capped", func(t *testing.T) {
		var ss []map[string]any
		for range 60 {
			ss = append(ss, gstatus("failure", strings.Repeat("e", 300), ""))
		}
		got := of(t, combined(ss...))
		assert.Equal(t, 60, got.Failed)
		assert.Len(t, got.Failing, maxFailing)
		assert.Len(t, got.Failing[0].Name, maxNameRune)
	})
	t.Run("none: no checks field, not pending", func(t *testing.T) {
		for _, body := range []string{`{"state":"pending","total_count":0,"statuses":null}`, `{"state":"pending","total_count":3,"statuses":[]}`,
			`{"total_count":0,"statuses":[{"status":"success"}]}`} {
			assert.Nil(t, of(t, answer(200, body)), body)
		}
	})
}

func TestTea_NothingOfTheTokenLeaves(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	const secret = "FAKE-TOKEN-do-not-leak"
	p := gpr(1, "main")
	list := loginJSON(giteaLogin(secret, teaBase, "", "true"))
	cookie := "Set-Cookie: " + secret
	for name, api := range map[string]step{
		"401":     answer(401, secret, cookie),
		"429":     answer(429, secret, cookie),
		"500":     answer(500, secret, cookie),
		"garbage": answer(200, secret, cookie),
		"ok":      {errOut: "HTTP/1.1 200 OK\n" + cookie, out: string(mustJSON(t, []giteaPR{p}))},
	} {
		m, d, _, _ := giteaModule(t, "https://"+secret+"@git.example.invalid/o/r", step{out: list}, api, combined())
		ri, err := m.locate(context.Background(), d)
		require.NoError(t, err)
		rv, err := m.tea.review(context.Background(), ri.login, ri.owner, ri.repo, ri.branch)
		b := mustJSON(t, rv)
		assert.NotContains(t, string(b), secret, name)
		if err != nil {
			assert.NotContains(t, err.Error(), secret, name)
		}
	}
	m, _, _, _ := giteaModule(t, "https://"+secret+"@git.example.invalid/o/r", step{out: secret, errOut: secret, code: 1})
	rec := asAdmin(m, context.Background())
	assert.NotContains(t, rec.Body.String(), secret)
	assert.NotContains(t, buf.String(), secret)
	assert.Contains(t, buf.String(), "[tea] pulls:", "the classification is logged")
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}
