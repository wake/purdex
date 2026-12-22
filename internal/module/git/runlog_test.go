package git

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func logLine(step, text string) string {
	return "lint\t" + step + "\t2026-12-11T18:14:29.0327206Z " + text
}

func TestExcerpt(t *testing.T) {
	t.Run("ends at the last error, not at the clean-up steps", func(t *testing.T) {
		raw := strings.Join([]string{
			logLine("Run lint", "starting"),
			logLine("Run lint", "x.go:1: unused variable"),
			logLine("Run lint", "##[error]Process completed with exit code 1."),
			logLine("UNKNOWN STEP", "Post job cleanup."),
			logLine("UNKNOWN STEP", "Cleaning up orphan processes"),
		}, "\n") + "\n"
		got, cut := excerpt([]byte(raw))
		assert.Equal(t, "starting\nx.go:1: unused variable\n##[error]Process completed with exit code 1.", got)
		assert.False(t, cut)
	})
	t.Run("the last of two errors", func(t *testing.T) {
		raw := logLine("a", "##[error]first") + "\n" + logLine("a", "between") + "\n" + logLine("b", "##[error]second") + "\n" + logLine("c", "tail")
		got, _ := excerpt([]byte(raw))
		assert.Equal(t, "##[error]first\nbetween\n##[error]second", got)
	})
	t.Run("no marker: the last 30 lines", func(t *testing.T) {
		var ls []string
		for i := 1; i <= 40; i++ {
			ls = append(ls, logLine("s", fmt.Sprintf("l%02d", i)))
		}
		got, cut := excerpt([]byte(strings.Join(ls, "\n")))
		lines := strings.Split(got, "\n")
		require.Len(t, lines, 30)
		assert.Equal(t, "l11", lines[0])
		assert.Equal(t, "l40", lines[29])
		assert.True(t, cut)
	})
	t.Run("empty", func(t *testing.T) {
		got, cut := excerpt(nil)
		assert.Equal(t, "", got)
		assert.False(t, cut)
	})
	t.Run("a line without the columns is kept whole", func(t *testing.T) {
		got, _ := excerpt([]byte("plain text\n"))
		assert.Equal(t, "plain text", got)
	})
	t.Run("over 2500 bytes: the oldest lines go, the error stays", func(t *testing.T) {
		var ls []string
		for i := 0; i < 20; i++ {
			ls = append(ls, logLine("s", fmt.Sprintf("%02d", i)+strings.Repeat("x", 198)))
		}
		ls = append(ls, logLine("s", "##[error]boom"))
		got, cut := excerpt([]byte(strings.Join(ls, "\n")))
		assert.LessOrEqual(t, len(got), 2500)
		assert.True(t, strings.HasSuffix(got, "##[error]boom"))
		assert.True(t, strings.HasPrefix(got, "0"), got[:5])
		assert.NotContains(t, got, "00xxx")
		assert.True(t, cut)
	})
	t.Run("one line over 2500 bytes is cut", func(t *testing.T) {
		got, cut := excerpt([]byte(logLine("s", strings.Repeat("é", 2000))))
		assert.LessOrEqual(t, len(got), 2500)
		assert.True(t, cut)
	})
	t.Run("control characters", func(t *testing.T) {
		got, _ := excerpt([]byte(logLine("s", "a\x1b[201~b\x00c\x1b[31mred\x1b[0m\r") + "\n"))
		assert.Equal(t, "abcred", got)
	})
}

func TestJobID(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/o/r/actions/runs/1/job/2":                       "2",
		"https://github.com/O/R/actions/runs/10/job/0099":                   "99",
		"https://github.com/o/other/actions/runs/1/job/2":                   "",
		"https://github.com/x/r/actions/runs/1/job/2":                       "",
		"https://evil.example/o/r/actions/runs/1/job/2":                     "",
		"http://github.com/o/r/actions/runs/1/job/2":                        "",
		"https://github.com/o/r/actions/runs/1":                             "",
		"https://github.com/o/r/actions/runs/a/job/2":                       "",
		"https://github.com/o/r/actions/runs/1/job/2x":                      "",
		"https://github.com/o/r/actions/runs/1/job/-2":                      "",
		"https://github.com/o/r/actions/runs/1/job/2/x":                     "",
		"https://github.com/o/r/actions/runs/1/job/2?a=b":                   "",
		"https://github.com/o/r/pull/1":                                     "",
		"https://github.com/o/r/actions/runs/1/job/99999999999999999999999": "",
		"": "",
	} {
		got, ok := jobID(in, "o", "r")
		assert.Equal(t, want, got, in)
		assert.Equal(t, want != "", ok, in)
	}
}

func TestGH_FailedLog(t *testing.T) {
	out := logLine("Run", "one") + "\n" + logLine("Run", "##[error]bad \x1b[201~ FAKE") + "\n" + logLine("UNKNOWN STEP", "cleanup")
	bin, dir := fakeGH(t, step{out: out})
	got, cut, err := ghRunner{bin: bin}.failedLog(context.Background(), "o", "r", "77")
	require.NoError(t, err)
	assert.Equal(t, "one\n##[error]bad  FAKE", got)
	assert.False(t, cut)
	assert.Equal(t, "run\nview\n-R\no/r\n--job\n77\n--log-failed\n", readFile(t, dir, "args.1"))

	t.Run("the failures that stop everything go up", func(t *testing.T) {
		for want, s := range map[error]step{
			errRateLimited:        {code: 1, errOut: "API rate limit exceeded"},
			errCLIUnauthenticated: {code: 4},
			errCLIMissing:         {},
		} {
			bin, _ := fakeGH(t, s)
			if want == errCLIMissing {
				bin += "-nope"
			}
			_, _, err := ghRunner{bin: bin}.failedLog(context.Background(), "o", "r", "1")
			assert.ErrorIs(t, err, want)
		}
	})
	t.Run("the ones about this log alone are an empty string", func(t *testing.T) {
		for name, s := range map[string]step{
			"expired":    {code: 1, errOut: "log not found"},
			"over limit": {raw: "/bin/dd if=/dev/zero bs=1048576 count=9 2>/dev/null"},
			"empty":      {},
		} {
			bin, _ := fakeGH(t, s)
			got, _, err := ghRunner{bin: bin}.failedLog(context.Background(), "o", "r", "1")
			assert.NoError(t, err, name)
			assert.Equal(t, "", got, name)
		}
	})
}
