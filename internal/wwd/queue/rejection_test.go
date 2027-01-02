package queue

import (
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/wwd/wire"
)

// A worker from before it masked what an install prints (mserv and air19 run one) sends the words as they came. What this host keeps of
// them is masked: the job's record and its log. The credential is made up.
func TestWhatAnOldWorkerSaysOfAFailedInstallIsKeptMasked(t *testing.T) {
	key := strings.Repeat("a1", 32)
	head := "deps_install_failed: the dependencies (key " + key + ") failed to install 2 times in a row on this host: "
	reason := head + "deps: install: install go.sum: exit status 1: fatal: unable to access 'https://fakeuser:fake-do-not-leak@example.invalid/x.git/': 403"
	want := head + "deps: install: install go.sum: exit status 1: fatal: unable to access 'https://[redacted]@example.invalid/x.git/': 403"
	f := newFixture(t)
	id, c := f.running(t)
	sent := &wire.Summary{Failures: []wire.Failure{}, Tail: []string{reason}}
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed, Summary: sent})
	require.NoError(t, err)
	require.NoError(t, f.putLog(t, id, c.ClaimID, reason+"\n"))

	assert.Equal(t, []string{want}, f.get(t, id).Result.Summary.Tail)
	assert.Equal(t, want+"\n", f.readLog(t, id))
	assert.Equal(t, []string{reason}, sent.Tail, "the caller's own is not changed")
}

// An old worker cut the output to its last 400 bytes before anything was masked: the word the cut went through may be the rest of a
// password, with no scheme before it.
func TestTheWordAnOldWorkerCutIsMasked(t *testing.T) {
	head := "deps_install_failed: the dependencies (key k) failed to install 2 times in a row on this host: install go.sum: exit status 1: "
	url := "https://fakeuser:fake-do-not-leak@example.invalid/x.git: 403 pkg@1.2.3 "
	for i := range strings.Index(url, "leak") { // wherever the cut went through the URL
		cut := url[i:] + strings.Repeat("y", 400-len(url[i:]))
		got := maskRejection(head + cut)
		assert.NotContains(t, got, "leak", "cut at %q", url[:i])
		assert.Contains(t, got, "[redacted]@example.invalid/x.git: 403 pkg@1.2.3 yyy", "cut at %q", url[:i])
	}
	// what JSON makes of it on the way here: a cut inside a character leaves bytes that each become a U+FFFD, three bytes long, and the
	// output may have held a U+FFFD of its own
	for _, torn := range []string{"\xad\x97leak@example.invalid/x ", "leak@example.invalid/x \ufffd ", "\xad\x97leak@example.invalid/x \ufffd "} {
		sent, err := json.Marshal(head + torn + strings.Repeat("y", 400-len(torn)))
		require.NoError(t, err)
		var came string
		require.NoError(t, json.Unmarshal(sent, &came))
		assert.NotContains(t, maskRejection(came), "leak", "%q", torn)
	}
	token := "//fake-do-not-leak@example.invalid/x "
	assert.NotContains(t, maskRejection(head+token+strings.Repeat("y", 400-len(token))), "leak", "a token is given as the user alone")
	whole := head + "pkg@1.2.3 is not in the registry"
	assert.Equal(t, whole, maskRejection(whole), "a text that was not cut has no such word")
}

// The line is gone through once, however many places the cut may be at: this runs while the queue is locked for writing.
func TestALineOfManyPlacesIsGoneThroughOnce(t *testing.T) {
	line := "deps_install_failed: the dependencies (key k) failed to install 2 times in a row on this host" + strings.Repeat(": a", 2000)
	assert.Less(t, testing.AllocsPerRun(5, func() { maskRejection(line) }), 200.0)
}

// The refusal of a key that failed a moment ago quotes nothing: its key stays.
func TestTheKeyOfAnInstallNotTriedAgainStays(t *testing.T) {
	line := "deps_install_failed: the dependencies (key " + strings.Repeat("a1", 32) + ") failed to install 2 times in a row on this host; not tried again before 12:00:00"
	assert.Equal(t, line, maskRejection(line))
}

// brokenOnce tells of the break once and then reads as an end.
type brokenOnce struct{ step int }

func (r *brokenOnce) Read(p []byte) (int, error) {
	r.step++
	switch r.step {
	case 1:
		return copy(p, "deps"), nil
	case 2:
		return 0, io.ErrUnexpectedEOF
	}
	return 0, io.EOF
}

// An upload that broke is not kept as if it were whole, whichever job it is of.
func TestABrokenLogOfARejectionIsNotKept(t *testing.T) {
	f := newFixture(t)
	id, c := f.running(t)
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed})
	require.NoError(t, err)
	require.NoError(t, f.putLog(t, id, c.ClaimID, "complete\n"))
	require.ErrorIs(t, f.q.PutLog(bg, id, c.ClaimID, &brokenOnce{}), io.ErrUnexpectedEOF)
	assert.Equal(t, "complete\n", f.readLog(t, id))
}

// The output of a job that ran is kept as the worker sent it, even when it reads like a rejection.
func TestTheOutputOfAJobThatRanIsKeptAsItCame(t *testing.T) {
	line := "deps_install_failed: https://u:p@example.invalid/x " + strings.Repeat("a1", 20)
	f := newFixture(t)
	id, c := f.running(t)
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed, Exit: new(int), StartedAt: new(time.Time), Summary: &wire.Summary{Failures: []wire.Failure{}, Tail: []string{line}}})
	require.NoError(t, err)
	require.NoError(t, f.putLog(t, id, c.ClaimID, line+"\n"))
	assert.Equal(t, []string{line}, f.get(t, id).Result.Summary.Tail)
	assert.Equal(t, line+"\n", f.readLog(t, id))
}

// The cap is on what was uploaded: masking does not bring a log under it.
func TestARejectionOverTheCapIsRefused(t *testing.T) {
	f := newFixture(t)
	body := "deps_install_failed: https://" + strings.Repeat("x", 100) + "@example.invalid"
	f.q.maxLog = int64(len(body)) - 1
	id, c := f.running(t)
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed})
	require.NoError(t, err)
	assert.ErrorIs(t, f.putLog(t, id, c.ClaimID, body), ErrLogTooLarge)
}

// Only what can be such a line is read into memory: a longer log is kept as it came.
func TestALongLogOfAnUnstartedJobIsPassedThrough(t *testing.T) {
	f := newFixture(t)
	id, c := f.running(t)
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed})
	require.NoError(t, err)
	body := "deps_install_failed: " + strings.Repeat("a word ", maxRejection/7)
	r := &countingReader{r: strings.NewReader(body)}
	out, err := f.q.maskLog(bg, id, r)
	require.NoError(t, err)
	assert.LessOrEqual(t, r.n, maxRejection+1, "the rest is not read yet")
	b, err := io.ReadAll(out)
	require.NoError(t, err)
	assert.True(t, string(b) == body, "every byte comes through")
}

type countingReader struct {
	r io.Reader
	n int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += n
	return n, err
}
