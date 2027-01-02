package git

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// step is one run of the fake gh: what it prints, what it says on stderr, how it exits. raw replaces out with a shell snippet.
type step struct {
	out, errOut, raw string
	code             int
}

// fakeGH writes a gh that only uses shell builtins (PATH may be empty) and records args, env and cwd of run n in dir/{args,env,pwd}.n.
func fakeGH(t *testing.T, steps ...step) (bin, dir string) {
	t.Helper()
	dir = t.TempDir()
	var sb strings.Builder
	fmt.Fprintf(&sb, "#!/bin/sh\nd=%q\nn=0\n[ -f \"$d/n\" ] && read n < \"$d/n\"\nn=$((n+1))\necho $n > \"$d/n\"\n", dir)
	sb.WriteString("for a; do printf '%s\\n' \"$a\"; done > \"$d/args.$n\"\n/usr/bin/env > \"$d/env.$n\"\npwd > \"$d/pwd.$n\"\ncase $n in\n")
	for i, s := range steps {
		fmt.Fprintf(&sb, "%d)\n", i+1)
		if s.errOut != "" {
			fmt.Fprintf(&sb, "while IFS= read -r l; do printf '%%s\\n' \"$l\"; done >&2 <<'EOF_ERR'\n%s\nEOF_ERR\n", s.errOut)
		}
		if s.raw != "" {
			sb.WriteString(s.raw + "\n")
		} else if s.out != "" {
			fmt.Fprintf(&sb, "while IFS= read -r l; do printf '%%s\\n' \"$l\"; done <<'EOF_OUT'\n%s\nEOF_OUT\n", s.out)
		}
		fmt.Fprintf(&sb, "exit %d ;;\n", s.code)
	}
	sb.WriteString("*) exit 99 ;;\nesac\n")
	bin = filepath.Join(dir, "gh")
	require.NoError(t, os.WriteFile(bin, []byte(sb.String()), 0o755))
	return bin, dir
}

func readFile(t *testing.T, dir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	require.NoError(t, err)
	return string(b)
}

// envHas: run 1 had a variable line that starts with prefix. A bool, so that a failing test does not print the developer's environment.
func envHas(t *testing.T, dir, prefix string) bool {
	t.Helper()
	return strings.Contains("\n"+readFile(t, dir, "env.1"), "\n"+prefix)
}

type testPR map[string]any

func prJSON(prs ...testPR) string {
	b, _ := json.Marshal(prs)
	return string(b)
}

func pr(n int, state string, checks ...map[string]any) testPR {
	return testPR{"number": n, "url": fmt.Sprintf("https://github.com/o/r/pull/%d", n), "title": "t", "state": state, "isDraft": false,
		"isCrossRepository": false, "statusCheckRollup": checks}
}

func run(name, status, concl, at string) map[string]any {
	return map[string]any{"__typename": "CheckRun", "name": name, "workflowName": "ci", "status": status, "conclusion": concl, "detailsUrl": "https://x/" + name, "startedAt": at}
}

func ctxStatus(name, state string) map[string]any {
	return map[string]any{"__typename": "StatusContext", "context": name, "state": state, "targetUrl": "https://s/" + name, "startedAt": "2026-01-01T00:00:00Z"}
}

func TestGH_ArgsEnvAndDir(t *testing.T) {
	t.Setenv("GH_REPO", "evil/x")
	t.Setenv("GH_HOST", "evil.example")
	t.Setenv("GH_DEBUG", "api")
	t.Setenv("DEBUG", "1")
	t.Setenv("CLICOLOR_FORCE", "1") // gh would colour the JSON even with NO_COLOR
	t.Setenv("GH_FORCE_TTY", "100%")
	t.Setenv("GIT_DIR", "/elsewhere")
	bin, dir := fakeGH(t, step{out: prJSON(pr(12, "OPEN"))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "-feat")
	require.NoError(t, err)
	assert.Equal(t, PR{Number: 12, URL: "https://github.com/o/r/pull/12", Title: "t", State: "open"}, *got.PR)
	assert.Equal(t, "pr\nlist\n--head=-feat\n--state\nopen\n--limit\n30\n--json\nnumber,url,title,state,isDraft,isCrossRepository,statusCheckRollup\n-R\no/r\n", readFile(t, dir, "args.1"))
	for _, want := range []string{"GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_NO_EXTENSION_UPDATE_NOTIFIER=1", "GH_PAGER=cat", "NO_COLOR=1"} {
		assert.True(t, envHas(t, dir, want+"\n"), want)
	}
	for _, bad := range []string{"GH_REPO=", "GH_HOST=", "GH_DEBUG=", "DEBUG=", "CLICOLOR_FORCE=", "GH_FORCE_TTY=", "GIT_DIR="} {
		assert.False(t, envHas(t, dir, bad), bad)
	}
	assert.Equal(t, "/\n", readFile(t, dir, "pwd.1"))
}

func TestGH_Errors(t *testing.T) {
	cases := []struct {
		name string
		s    step
		want error
	}{
		{"exit 4", step{errOut: "To get started with GitHub CLI, please run: gh auth login", code: 4}, errCLIUnauthenticated},
		{"401", step{errOut: "HTTP 401: Bad credentials", code: 1}, errCLIUnauthenticated},
		{"rate limit", step{errOut: "GraphQL: API Rate Limit exceeded", code: 1}, errRateLimited},
		{"429", step{errOut: "HTTP 429", code: 1}, errRateLimited},
		{"secondary rate limit", step{errOut: "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.", code: 1}, errRateLimited},
		{"abuse detection", step{errOut: "HTTP 403: You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.", code: 1}, errRateLimited},
		{"other", step{errOut: "boom", code: 1}, errProviderFailed},
		{"bad json", step{out: "not json"}, errProviderFailed},
		{"over the limit", step{raw: "/bin/dd if=/dev/zero bs=1048576 count=9 2>/dev/null"}, errProviderFailed},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			bin, _ := fakeGH(t, c.s, step{out: "[]"}) // a failure taken for "no pull request" would go on to the second query and succeed
			_, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
			assert.ErrorIs(t, err, c.want)
		})
	}
	t.Run("timeout", func(t *testing.T) { // the only one with a short deadline: on a busy host the others would run into it
		bin, _ := fakeGH(t, step{raw: "exec /bin/sleep 5"})
		_, err := ghRunner{bin: bin, timeout: 300 * time.Millisecond}.review(context.Background(), "o", "r", "b")
		assert.ErrorIs(t, err, errProviderTimeout)
	})
	t.Run("missing", func(t *testing.T) {
		_, err := ghRunner{bin: filepath.Join(t.TempDir(), "nope")}.review(context.Background(), "o", "r", "b")
		assert.ErrorIs(t, err, errCLIMissing)
	})
	t.Run("caller gone", func(t *testing.T) {
		bin, _ := fakeGH(t, step{raw: "/bin/sleep 5"})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := ghRunner{bin: bin}.review(ctx, "o", "r", "b")
		assert.ErrorIs(t, err, context.Canceled)
	})
}

func TestGH_ChecksClassification(t *testing.T) {
	bin, _ := fakeGH(t, step{out: prJSON(pr(1, "OPEN",
		run("a", "COMPLETED", "SUCCESS", "2026-01-01T00:00:00Z"),
		run("b", "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z"),
		run("c", "COMPLETED", "CANCELLED", "2026-01-01T00:00:00Z"),
		run("d", "COMPLETED", "TIMED_OUT", "2026-01-01T00:00:00Z"),
		run("e", "COMPLETED", "NEUTRAL", "2026-01-01T00:00:00Z"),
		run("f", "COMPLETED", "SKIPPED", "2026-01-01T00:00:00Z"),
		run("g", "IN_PROGRESS", "", "2026-01-01T00:00:00Z"),
		run("h", "QUEUED", "", "2026-01-01T00:00:00Z"),
		ctxStatus("s1", "SUCCESS"), ctxStatus("s2", "PENDING"), ctxStatus("s3", "EXPECTED"), ctxStatus("s4", "FAILURE"), ctxStatus("s5", "ERROR"),
	))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, 2, got.Checks.Passed)
	assert.Equal(t, 5, got.Checks.Failed) // b c d s4 s5
	assert.Equal(t, 4, got.Checks.Pending)
	assert.Equal(t, FailedCheck{Name: "ci / b", URL: "https://x/b"}, got.Checks.Failing[0])
	assert.Equal(t, FailedCheck{Name: "s4", URL: "https://s/s4"}, got.Checks.Failing[3])
}

func TestGH_RerunCountsTheLatestOnly(t *testing.T) {
	bin, _ := fakeGH(t, step{out: prJSON(pr(1, "OPEN",
		run("a", "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z"),
		run("a", "COMPLETED", "SUCCESS", "2026-01-01T00:05:00Z"),
		run("b", "COMPLETED", "SUCCESS", "2026-01-01T00:09:00Z"),
		run("b", "COMPLETED", "FAILURE", "2026-01-01T00:01:00Z"),
		run("c", "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z"),
		run("c", "COMPLETED", "SUCCESS", "2026-01-01T00:00:00.5Z"), // later, though it sorts first as text
	))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, Checks{Passed: 3, Failing: []FailedCheck{}}, *got.Checks)
}

func TestGH_AStatusAndACheckRunOfOneNameAreTwoChecks(t *testing.T) {
	app := run("ci", "COMPLETED", "SUCCESS", "2026-01-02T00:00:00Z")
	app["workflowName"] = "" // a check run posted by an app has no workflow
	bin, _ := fakeGH(t, step{out: prJSON(pr(1, "OPEN", ctxStatus("ci", "FAILURE"), app))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, 1, got.Checks.Passed)
	assert.Equal(t, 1, got.Checks.Failed, "the later success of the other kind does not replace the failed status")
}

func TestGH_FailingIsCapped(t *testing.T) {
	var cs []map[string]any
	for i := 0; i < 60; i++ {
		cs = append(cs, run(fmt.Sprintf("n%02d", i), "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z"))
	}
	cs[0]["name"] = strings.Repeat("é", 300)
	bin, _ := fakeGH(t, step{out: prJSON(pr(1, "OPEN", cs...))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, 60, got.Checks.Failed)
	assert.Len(t, got.Checks.Failing, 50)
	assert.Equal(t, 200, len([]rune(got.Checks.Failing[0].Name)))
}

func TestGH_NoChecksIsZeros(t *testing.T) {
	bin, _ := fakeGH(t, step{out: prJSON(pr(1, "OPEN"))})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	b, _ := json.Marshal(got)
	assert.JSONEq(t, `{"provider":"github","pr":{"number":1,"url":"https://github.com/o/r/pull/1","title":"t","state":"open","draft":false},"checks":{"passed":0,"failed":0,"pending":0,"failing":[]}}`, string(b))
}

func TestGH_OpenFirstThenAll(t *testing.T) {
	t.Run("open found: one call", func(t *testing.T) {
		draft := pr(7, "OPEN")
		draft["isDraft"] = true
		bin, dir := fakeGH(t, step{out: prJSON(pr(3, "OPEN"), draft)})
		got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
		require.NoError(t, err)
		assert.Equal(t, 7, got.PR.Number, "the newest")
		assert.True(t, got.PR.Draft)
		assert.NoFileExists(t, filepath.Join(dir, "args.2"))
	})
	t.Run("none open: asks for all and takes the newest", func(t *testing.T) {
		bin, dir := fakeGH(t, step{out: "[]"}, step{out: prJSON(pr(5, "MERGED"), pr(9, "CLOSED"))})
		got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
		require.NoError(t, err)
		assert.Equal(t, 9, got.PR.Number)
		assert.Equal(t, "closed", got.PR.State)
		assert.Contains(t, readFile(t, dir, "args.2"), "--state\nall\n--limit\n10\n")
	})
	t.Run("none at all", func(t *testing.T) {
		bin, _ := fakeGH(t, step{out: "[]"}, step{out: "[]"})
		got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
		require.NoError(t, err)
		assert.Nil(t, got.PR)
		assert.Nil(t, got.Checks)
	})
	t.Run("a fork's branch of the same name does not count", func(t *testing.T) {
		fork := pr(8, "OPEN")
		fork["isCrossRepository"] = true
		bin, dir := fakeGH(t, step{out: prJSON(fork)}, step{out: prJSON(fork)})
		got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
		require.NoError(t, err)
		assert.Nil(t, got.PR)
		assert.FileExists(t, filepath.Join(dir, "args.2"))
	})
}

func TestGH_OnlyHTTPSLinks(t *testing.T) {
	p := pr(1, "OPEN", run("a", "COMPLETED", "FAILURE", "2026-01-01T00:00:00Z"))
	p["url"] = "javascript:alert(1)"
	p["statusCheckRollup"].([]map[string]any)[0]["detailsUrl"] = "http://insecure/x"
	bin, _ := fakeGH(t, step{out: prJSON(p)})
	got, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, "", got.PR.URL)
	assert.Equal(t, "", got.Checks.Failing[0].URL)
}

func TestGH_FindsGHInTheProbeDirsAndNeverTheRealOne(t *testing.T) {
	empty := t.TempDir()
	t.Setenv("PATH", empty)
	_, err := ghRunner{probe: []string{empty}}.review(context.Background(), "o", "r", "b")
	assert.ErrorIs(t, err, errCLIMissing, "nothing on PATH or in the probe dirs: no fallback to a real gh")

	notExec, isDir := t.TempDir(), t.TempDir() // neither is a gh that can run: the search goes on
	require.NoError(t, os.WriteFile(filepath.Join(notExec, "gh"), []byte("#!/bin/sh\n"), 0o644))
	require.NoError(t, os.Mkdir(filepath.Join(isDir, "gh"), 0o755))
	bin, _ := fakeGH(t, step{out: prJSON(pr(2, "OPEN"))})
	got, err := ghRunner{probe: []string{empty, notExec, isDir, filepath.Dir(bin)}}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, 2, got.PR.Number)

	bin2, _ := fakeGH(t, step{out: prJSON(pr(4, "OPEN"))})
	t.Setenv("PATH", filepath.Dir(bin2))
	got, err = ghRunner{probe: []string{empty}}.review(context.Background(), "o", "r", "b")
	require.NoError(t, err)
	assert.Equal(t, 4, got.PR.Number, "PATH first")
}

func TestGH_NothingOfTheTokenLeaves(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	bin, _ := fakeGH(t, step{errOut: "HTTP 401 FAKE-TOKEN-do-not-leak https://FAKE-TOKEN-do-not-leak@github.com/o/r", out: "FAKE-TOKEN-do-not-leak", code: 1})
	_, err := ghRunner{bin: bin}.review(context.Background(), "o", "r", "b")
	require.ErrorIs(t, err, errCLIUnauthenticated)
	assert.NotContains(t, err.Error(), "FAKE-TOKEN")
	assert.NotContains(t, buf.String(), "FAKE-TOKEN")
	assert.NotEmpty(t, buf.String(), "the classification and the exit code are logged")
}
