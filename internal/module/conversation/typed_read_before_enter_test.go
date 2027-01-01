package conversation

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/promptq"
)

// #4624: the composer is read once more between the accepted fill and the Enter.

// afterFill: the fill is accepted and the composer then holds what becomes says.
func afterFill(t *testing.T, becomes func(filled string) string) (*tenv, *composer) {
	t.Helper()
	te, comp := newTEnv(t), &composer{}
	te.fm.onJob = comp.job
	te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) {
		comp.set(becomes(j.Text))
		return promptq.Outcome{Status: promptq.Accepted, FilledAt: time.Now().UnixMilli()}, true
	}
	return te, comp
}

func same(s string) string { return s }

func TestReadBeforeEnter_AChangedComposerGetsNoEnter(t *testing.T) {
	for _, c := range []struct{ name, route, left string }{
		{"other text", "submit", "other words"},
		{"typed on", "submit", "x and more"},
		{"sent by the person", "submit", ""},
		{"reset", "submit-reset", "other words"},
	} {
		t.Run(c.name, func(t *testing.T) {
			te, comp := afterFill(t, func(string) string { return c.left })
			answer(t, te.on(c.route, "r1", nil), 409, "refused", "fill", "text_left_in_terminal")
			assert.Zero(t, te.keys.n())
			assert.Equal(t, c.left, comp.now())
			assert.Equal(t, stageUnknown, stagesOf(te.mod)["r1"].Stage)
		})
	}
}

func TestReadBeforeEnter_ASendByThePersonIsReadByItsItem(t *testing.T) {
	te, _ := afterFill(t, func(string) string { return "" })
	answer(t, te.submit("r1", "same text"), 409, "refused", "fill", "text_left_in_terminal")
	te.mod.stages.observe(sid, nil, false, []stageItem{{ID: "new", Text: "same text", At: time.Now().UnixMilli() + 300}}, time.Now())
	got := stagesOf(te.mod)["r1"]
	assert.Equal(t, stageRead, got.Stage)
	assert.Equal(t, "new", got.ItemID)
}

// The composer still holds exactly our text, but the read says it was cut, or does not succeed: cleared and refused.
func TestReadBeforeEnter_AReadThatProvesNothingIsRefused(t *testing.T) {
	for name, out := range map[string]promptq.Outcome{
		"cut":     {Status: promptq.Accepted, Text: "x", Truncated: true},
		"dropped": {Status: promptq.Dropped, Reason: "no_composer", Text: "x"},
	} {
		t.Run(name, func(t *testing.T) {
			te, comp := afterFill(t, same)
			te.fm.onJob = func(j promptq.Job) promptq.Outcome {
				if j.Kind == promptq.KindRead {
					return out
				}
				return comp.job(j)
			}
			answer(t, te.submit("r1", "x"), 409, "refused", "", "stale")
			assert.Zero(t, te.keys.n())
			assert.Empty(t, comp.now())
		})
	}
}

// The mod takes the read and is not heard from again: the answer comes within the bound, without an Enter.
func TestReadBeforeEnter_AReadWithNoAnswerIsBounded(t *testing.T) {
	for name, gone := range map[string]bool{"silent": false, "offline": true} {
		t.Run(name, func(t *testing.T) {
			te, comp := afterFill(t, same)
			te.q.HandTimeout = time.Minute // only the route's own limit ends the read
			release := make(chan struct{})
			t.Cleanup(func() { close(release) }) // runs before the mod is stopped
			te.fm.onJob = func(j promptq.Job) promptq.Outcome {
				if gone {
					te.owners.drop()
				}
				<-release
				return comp.job(j)
			}
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- te.submit("r1", "x") }()
			select {
			case w := <-done:
				answer(t, w, 409, "refused", "fill", "text_left_in_terminal")
			case <-time.After(enterFreshness + 3*time.Second):
				t.Fatal("no answer")
			}
			assert.Zero(t, te.keys.n())
		})
	}
}

func TestReadBeforeEnter_ADialogDuringTheReadGetsNoEnter(t *testing.T) {
	te, comp := afterFill(t, same)
	te.fm.onJob = func(j promptq.Job) promptq.Outcome {
		if j.Kind == promptq.KindRead {
			te.light.mu.Lock()
			te.light.seq = []string{"waiting"}
			te.light.mu.Unlock()
		}
		return comp.job(j)
	}
	answer(t, te.submit("r1", "x"), 409, "refused", "", "waiting")
	assert.Zero(t, te.keys.n())
}

func TestReadBeforeEnter_AHangUpDuringTheReadStillSends(t *testing.T) {
	te, comp := afterFill(t, same)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	te.fm.onJob = func(j promptq.Job) promptq.Outcome {
		cancel()
		<-time.After(30 * time.Millisecond) // a wait that ended with the request would be over by now
		return comp.job(j)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+tCode+"/submit", strings.NewReader(body("r1", "x", tInst))).WithContext(ctx)
	te.mux.ServeHTTP(httptest.NewRecorder(), req)
	assert.Equal(t, 1, te.keys.n())
	assert.Zero(t, te.fm.count(promptq.KindClearIf))
}

func TestReadBeforeEnter_OneReadBetweenFillAndEnter(t *testing.T) {
	te, comp := afterFill(t, same)
	var mu sync.Mutex
	var order []string
	note := func(s string) { mu.Lock(); order = append(order, s); mu.Unlock() }
	fill := te.fm.onFill
	te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) { note(j.Kind); return fill(j) }
	te.fm.onJob = func(j promptq.Job) promptq.Outcome { note(j.Kind); return comp.job(j) }
	te.keys.onCall = func(keyCall) { note("enter") }
	answer(t, te.submit("r1", "x"), 200, "handed", "fill", "")
	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{promptq.KindFill, promptq.KindRead, "enter"}, order)
}

func TestReadBeforeEnter_NothingOfTheTextIsLogged(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	te, _ := afterFill(t, func(s string) string { return s + " qvx-7716 typed on" })
	answer(t, te.submit("r1", "kjw-2043 synthetic words"), 409, "refused", "fill", "text_left_in_terminal")
	assert.NotContains(t, logs.String(), "kjw-2043")
	assert.NotContains(t, logs.String(), "qvx-7716")
}

// The read and the Enter share the fill's freshness. The read starts 1.4 s after the fill report (the route's clock is moved).
func TestReadBeforeEnter_TheReadDoesNotStretchTheFillsFreshness(t *testing.T) {
	for _, c := range []struct {
		name    string
		atRead  time.Duration // the clock when the read is answered
		answers time.Duration // real time the mod takes to answer
	}{
		{"the read crosses 1.5 s", 1600 * time.Millisecond, 0},
		{"no answer in what is left", 1400 * time.Millisecond, 300 * time.Millisecond},
	} {
		t.Run(c.name, func(t *testing.T) {
			te, comp := afterFill(t, same)
			te.q.HandTimeout, te.q.Wait = time.Minute, 5*time.Second
			var ahead atomic.Int64
			ahead.Store(int64(1400 * time.Millisecond))
			te.mod.tune.now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
			te.fm.onJob = func(j promptq.Job) promptq.Outcome {
				if j.Kind == promptq.KindRead {
					ahead.Store(int64(c.atRead))
					<-time.After(c.answers)
				}
				return comp.job(j)
			}
			answer(t, te.submit("r1", "x"), 409, "refused", "", "stale")
			assert.Zero(t, te.keys.n())
		})
	}
}

// The same words arriving late may be a resent snapshot of the composer as it was: no Enter.
func TestReadBeforeEnter_ALateAnswerIsNotUsed(t *testing.T) {
	te, comp := afterFill(t, same)
	te.q.HandTimeout, te.q.Wait = time.Minute, 5*time.Second
	te.fm.onJob = func(j promptq.Job) promptq.Outcome {
		if j.Kind == promptq.KindRead {
			<-time.After(900 * time.Millisecond) // past 600 ms, well inside the fill's 1.5 s
		}
		return comp.job(j)
	}
	answer(t, te.submit("r1", "x"), 409, "refused", "", "stale")
	assert.Zero(t, te.keys.n())
}

func TestReadBeforeEnter_TheReadEndsBeforeTheModResends(t *testing.T) {
	raw, err := os.ReadFile("../../../cmd/pdx/plugin/purdex/hooks/workbook.js")
	require.NoError(t, err)
	m := regexp.MustCompile(`PROMPT_RESULT_RETRY_MS = (\d+)`).FindSubmatch(raw)
	require.NotNil(t, m)
	ms, err := strconv.Atoi(string(m[1]))
	require.NoError(t, err)
	assert.Less(t, enterReadTimeout, time.Duration(ms)*time.Millisecond)
}

// The read's context and its answer can both be ready: the route's own clock decides whether the answer came in time.
func TestReadBeforeEnter_AnAnswerOlderThanTheReadLimitIsNotUsed(t *testing.T) {
	for _, c := range []struct {
		name string
		took time.Duration // how far the clock moves during the read; the fill's 1.5 s is not reached
		sent bool
	}{
		{"700 ms", 700 * time.Millisecond, false},
		{"500 ms", 500 * time.Millisecond, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			te, comp := afterFill(t, same)
			var ahead atomic.Int64
			te.mod.tune.now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
			te.fm.onJob = func(j promptq.Job) promptq.Outcome {
				if j.Kind == promptq.KindRead {
					ahead.Store(int64(c.took))
				}
				return comp.job(j)
			}
			w := te.submit("r1", "x")
			if c.sent {
				answer(t, w, 200, "handed", "fill", "")
				assert.Equal(t, 1, te.keys.n())
				return
			}
			answer(t, w, 409, "refused", "", "stale")
			assert.Zero(t, te.keys.n())
		})
	}
}
