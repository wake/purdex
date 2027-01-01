package conversation

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/wake/purdex/internal/promptq"
)

// A fill that read back different text: the mod leaves the composer alone and reports unknown/fill_mismatch (#4561).

// mismatched makes the mod report that, and answer the clean-up with clear: accepted only when the composer is exactly ours.
func mismatched(te *tenv, clear string) {
	te.fm.onFill = func(promptq.Job) (promptq.Outcome, bool) {
		return promptq.Outcome{Status: promptq.Unknown, Reason: "fill_mismatch"}, true
	}
	te.fm.onClear = func(int) promptq.Outcome { return promptq.Outcome{Status: clear, Reason: "not_ours"} }
}

func TestTypedMismatch_OtherTextStaysAndIsAnsweredAsLeftInTheTerminal(t *testing.T) {
	for _, route := range []string{"submit", "submit-reset"} {
		t.Run(route, func(t *testing.T) {
			te := newTEnv(t)
			mismatched(te, promptq.Dropped)
			send := func() *httptest.ResponseRecorder {
				return te.on(route, "m1", resetReq{"expected_input": expectedFor(route)})
			}
			answer(t, send(), 409, "refused", "fill", "text_left_in_terminal")
			assert.Equal(t, stageUnknown, stagesOf(te.mod)["m1"].Stage)
			answer(t, send(), 409, "refused", "fill", "text_left_in_terminal")
			assert.Equal(t, 1, te.fm.count(promptq.KindFill))
			assert.Zero(t, te.keys.n())

			holding(te, heldText, false) // what stayed there blocks the next message and comes back with the refusal
			next := te.submit("m2", "y")
			answer(t, next, 409, "refused", "", "input_not_empty")
			assert.Equal(t, heldText, inputOf(t, next).Input)
		})
	}
}

// expected_input is only legal on the reset route.
func expectedFor(route string) string {
	if route == "submit-reset" {
		return "old draft"
	}
	return ""
}

func TestTypedMismatch_ExactlyOurTextIsClearedAndRefused(t *testing.T) {
	for _, route := range []string{"submit", "submit-reset"} {
		t.Run(route, func(t *testing.T) {
			te := newTEnv(t)
			mismatched(te, promptq.Accepted)
			for range 2 {
				w := te.on(route, "m1", resetReq{"expected_input": expectedFor(route)})
				answer(t, w, 409, "refused", "", "fill_mismatch")
			}
			assert.Equal(t, stageFailed, stagesOf(te.mod)["m1"].Stage)
			assert.Equal(t, 1, te.fm.count(promptq.KindClearIf))
			assert.Zero(t, te.keys.n())
		})
	}
}

// A request that left is still the finaliser's: it answers nobody, and the row keeps the mod's reason for a repeat.
func TestTypedMismatch_AGoneClientIsLeftToTheFinaliser(t *testing.T) {
	te := newTEnv(t)
	mismatched(te, promptq.Accepted)
	release := make(chan struct{})
	report := sync.OnceFunc(func() { close(release) })
	t.Cleanup(report) // runs before the mod is stopped: a failed test must not leave it blocked
	fill := te.fm.onFill
	te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) { <-release; return fill(j) }
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+tCode+"/submit", strings.NewReader(body("cg1", "x", tInst))).WithContext(ctx)
	done := make(chan struct{})
	go func() { te.mux.ServeHTTP(httptest.NewRecorder(), req); close(done) }()
	eventually(t, "the fill is handed out", func() bool { return te.fm.count(promptq.KindFill) == 1 })
	cancel()
	<-done
	te.mod.finMu.Lock()
	_, finalising := te.mod.finalising["cg1"]
	te.mod.finMu.Unlock()
	assert.True(t, finalising, "the handler returned without leaving a finaliser")
	report() // only now: nothing of the request is left to clean up
	eventually(t, "the finaliser cleans up", func() bool {
		r, ok := te.q.Lookup("cg1")
		return ok && r.Phase == promptq.PhaseCleared
	})
	answer(t, te.submit("cg1", "x"), http.StatusConflict, "refused", "", "fill_mismatch")
	assert.Equal(t, 1, te.fm.count(promptq.KindClearIf))
	assert.Zero(t, te.keys.n())
}
