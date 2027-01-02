package queue

import (
	"strings"
	"testing"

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

// The output of a job that ran is kept as the worker sent it.
func TestTheOutputOfAJobThatRanIsKeptAsItCame(t *testing.T) {
	line := "got https://u:p@example.invalid/x " + strings.Repeat("a1", 20)
	f := newFixture(t)
	id, c := f.running(t)
	_, err := f.q.Result(bg, id, wire.ResultRequest{ClaimID: c.ClaimID, State: wire.StateFailed, Summary: &wire.Summary{Failures: []wire.Failure{}, Tail: []string{line}}})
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
	assert.ErrorIs(t, f.putLog(t, id, c.ClaimID, body), ErrLogTooLarge)
}
