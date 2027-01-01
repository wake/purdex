package conversation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// P2a-2 B3: the composer's text comes back with the refusal, and reset replaces exactly the text the person was shown.

const heldText = "zqx-9431 held words"

type resetReq map[string]any

// reset posts to the reset route; on posts the same body to the route named (the plain /submit ignores a "reset" field).
func (te *tenv) reset(id string, extra resetReq) *httptest.ResponseRecorder {
	return te.on("submit-reset", id, extra)
}

func (te *tenv) on(route, id string, extra resetReq) *httptest.ResponseRecorder {
	return te.post("/api/sessions/"+tCode+"/"+route, resetBody(id, extra))
}

func resetBody(id string, extra resetReq) string {
	req := resetReq{"text": "x", "client_msg_id": id, "expected_tmux_instance": tInst, "expected_session_id": sid}
	for k, v := range extra {
		req[k] = v
	}
	b, _ := json.Marshal(req)
	return string(b)
}

// holding makes the mod behave like one whose composer holds text: a fill goes in only when it is empty or expected.
func holding(te *tenv, text string, truncated bool) {
	te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) {
		if text != "" && text != j.Expect {
			return promptq.Outcome{Status: promptq.Dropped, Reason: "input_not_empty", Text: text, Truncated: truncated}, true
		}
		return promptq.Outcome{Status: promptq.Accepted}, true
	}
}

type inputAnswer struct {
	Reason    string `json:"reason"`
	Input     string `json:"input"`
	Truncated bool   `json:"input_truncated"`
}

func inputOf(t *testing.T, w *httptest.ResponseRecorder) inputAnswer {
	t.Helper()
	var a inputAnswer
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &a))
	return a
}

// The text is in the first answer only: not in a replay, the stages, the ledger or the log. 16 KB of it does not cost the stage.
func TestTypedReset_TheComposersTextIsInTheAnswerAndNowhereElse(t *testing.T) {
	long := heldText + strings.Repeat("<", promptq.MaxTextBytes-len(heldText))
	for _, c := range []struct{ name, held, reason string }{
		{"short", heldText, "input_not_empty"},
		{"attachment", heldText + " [Image #1]", "input_has_attachment"},
		{"16 KB", long, "input_not_empty"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var logs bytes.Buffer
			log.SetOutput(&logs)
			t.Cleanup(func() { log.SetOutput(os.Stderr) })
			te := newTEnv(t)
			holding(te, c.held, true)
			first := te.submit("i1", "x")
			answer(t, first, 409, "refused", "", c.reason)
			assert.Equal(t, inputAnswer{c.reason, c.held, true}, inputOf(t, first))
			assert.Zero(t, te.keys.n())

			again := te.submit("i1", "x")
			assert.Equal(t, inputAnswer{Reason: c.reason}, inputOf(t, again), "replay")
			stage := stagesOf(te.mod)["i1"]
			assert.Equal(t, []any{stageFailed, c.reason}, []any{stage.Stage, stage.Reason})
			frame, err := json.Marshal(stage)
			require.NoError(t, err)
			row, err := json.Marshal(phaseOf(t, te.q, "i1"))
			require.NoError(t, err)
			for _, kept := range []string{string(frame), string(row), logs.String()} {
				assert.NotContains(t, kept, heldText)
			}
		})
	}
}

func TestTypedReset_Validation(t *testing.T) {
	big := strings.Repeat("<", promptq.MaxTextBytes) // every byte escaped in JSON: the body limit must still take it
	for _, c := range []struct {
		name   string
		extra  resetReq
		plain  bool // sent to /submit
		status int
		reason string
	}{
		{"no session id", resetReq{"expected_session_id": ""}, false, 400, "bad_expected_session_id"},
		{"expected_input on /submit", resetReq{"expected_input": "a", "reset": true}, true, 400, "bad_reset"},
		{"expected_input over 16 KB", resetReq{"expected_input": big + "a"}, false, 400, "bad_reset"},
		{"16 KB expected_input and a full text, all escaped", resetReq{"expected_input": big, "text": strings.Repeat("<", maxPromptBytes)}, false, 200, ""},
		{"a shown attachment", resetReq{"expected_input": "see [Pasted text #1 +3 lines]"}, false, 409, "input_has_attachment"},
	} {
		t.Run(c.name, func(t *testing.T) {
			te := newTEnv(t)
			te.keys.notNow = tmux.ErrPaneBusy
			route := "submit-reset"
			if c.plain {
				route = "submit"
			}
			w := te.on(route, "v1", c.extra)
			if c.status == 200 {
				answer(t, w, 200, "handed", "fill", "")
				return
			}
			answer(t, w, c.status, map[int]string{409: "refused"}[c.status], "", c.reason)
			assert.Empty(t, te.fm.jobs)
			assert.Empty(t, te.keys.cancels)
			assert.Zero(t, te.keys.n())
		})
	}
}

// Anything that stops a reset before the pane is touched: nothing cancelled, nothing sent, nothing typed.
func TestTypedReset_RefusedBeforeThePaneIsTouched(t *testing.T) {
	for _, c := range []struct {
		name, reason string
		setup        func(t *testing.T) *tenv
		extra        resetReq
	}{
		{"no mod, past the keys window", "no_owner_yet", keysEnv, resetReq{"expected_input": heldText}},
		{"another conversation", "owner_changed", newTEnv, resetReq{"expected_session_id": "99999999-9999-4999-8999-999999999999"}},
		{"waiting", "waiting", func(t *testing.T) *tenv { te := newTEnv(t); te.light.seq = []string{"waiting"}; return te }, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			te := c.setup(t)
			te.keys.notNow = tmux.ErrPaneBusy
			answer(t, te.reset("n1", c.extra), 409, "refused", "", c.reason)
			assert.Empty(t, te.fm.jobs)
			assert.Empty(t, te.keys.cancels)
			assert.Empty(t, te.keys.checks)
			assert.Zero(t, te.keys.n())
		})
	}
}

func TestTypedReset_AScrolledPaneIsLeftOnceAndOnlyForAReset(t *testing.T) {
	pane := keyCall{sid: "$1", inst: tInst, pane: "%5"}
	for _, c := range []struct {
		name, reason string
		reset        bool
		prep         func(*tKeys)
		cancels      int
		checks       int
	}{
		{"reset leaves copy mode", "", true, func(k *tKeys) {}, 1, 2},
		{"a plain submit does not, whatever the body says", "pane_busy", false, func(k *tKeys) {}, 0, 1},
		{"a mode that stays", "pane_busy", true, func(k *tKeys) { k.stuck = true }, 1, 2},
		{"the cancel cannot run", "tmux_unavailable", true, func(k *tKeys) { k.cancelErr = errors.New("tmux gone") }, 1, 1},
		{"another tmux server", "generation", true, func(k *tKeys) { k.notNow = tmux.ErrGenerationMismatch }, 0, 1},
		{"the mod leaves during the check", "no_owner_yet", true, nil, 0, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			te := newTEnv(t)
			te.keys.notNow = tmux.ErrPaneBusy
			if c.prep == nil {
				te.keys.onCheck = te.owners.drop
			} else {
				c.prep(te.keys)
			}
			var w *httptest.ResponseRecorder
			if c.reset {
				w = te.reset("c1", nil)
			} else {
				w = te.on("submit", "c1", resetReq{"reset": true})
			}
			if c.reason == "" {
				answer(t, w, 200, "handed", "fill", "")
			} else {
				answer(t, w, 409, "refused", "", c.reason)
				assert.Empty(t, te.fm.jobs)
				assert.Zero(t, te.keys.n())
			}
			assert.Len(t, te.keys.checks, c.checks)
			require.Len(t, te.keys.cancels, c.cancels)
			for _, got := range te.keys.cancels {
				assert.Equal(t, pane, got)
			}
		})
	}
}

// The two routes share the replay ledger: an id sent through one is answered, not typed again, through the other.
func TestTypedReset_TheRoutesShareTheReplayLedger(t *testing.T) {
	te := newTEnv(t)
	answer(t, te.reset("s1", nil), 200, "handed", "fill", "")
	answer(t, te.on("submit", "s1", nil), 200, "handed", "fill", "")
	assert.Equal(t, 1, te.keys.n())
	assert.Equal(t, 1, te.fm.count(promptq.KindFill))
}

// A reset runs to the end though the App hangs up: cancelled with the request, the fill would replace the draft and the
// clean-up would then take our text out, with nothing sent. The draft goes only when it is the one that was shown.
func TestTypedReset_AHangUpDoesNotStopIt(t *testing.T) {
	for _, when := range []string{"queued", "handed to the mod"} {
		for _, c := range []struct {
			expected, reason string
			keys             int
		}{{heldText, "", 1}, {"something else", "input_not_empty", 0}} {
			t.Run(when+"/"+c.expected, func(t *testing.T) {
				te := newTEnv(t)
				holding(te, heldText, false)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if when == "queued" {
					te.keys.onCheck = cancel
				} else {
					fill := te.fm.onFill
					te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) {
						cancel()
						<-time.After(30 * time.Millisecond) // a wait that ended with the request would be over by now
						return fill(j)
					}
				}
				req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+tCode+"/submit-reset", strings.NewReader(resetBody("h1", resetReq{"expected_input": c.expected}))).WithContext(ctx)
				te.mux.ServeHTTP(httptest.NewRecorder(), req)
				assert.Equal(t, c.keys, te.keys.n(), "Enter")
				assert.Zero(t, te.fm.count(promptq.KindClearIf))
				again := te.reset("h1", resetReq{"expected_input": c.expected})
				if c.reason == "" {
					answer(t, again, 200, "handed", "fill", "")
				} else {
					answer(t, again, 409, "refused", "", c.reason)
				}
				assert.Equal(t, c.keys, te.keys.n(), "a resend types nothing")
			})
		}
	}
}

// clearsSeen records how many clean-ups had run when the answer was written.
type clearsSeen struct {
	*httptest.ResponseRecorder
	fm *tMod
	n  int
}

func (w *clearsSeen) Write(b []byte) (int, error) {
	w.n = w.fm.count(promptq.KindClearIf)
	return w.ResponseRecorder.Write(b)
}

// A reset whose fill was never reported is a real unknown even with the App gone: cleaned up under this request's locks,
// not left to the finaliser of a caller that left.
func TestTypedReset_ALostFillIsCleanedBeforeTheAnswer(t *testing.T) {
	te := newTEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	te.fm.onFill = func(promptq.Job) (promptq.Outcome, bool) { cancel(); return promptq.Outcome{}, false }
	w := &clearsSeen{ResponseRecorder: httptest.NewRecorder(), fm: te.fm}
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+tCode+"/submit-reset", strings.NewReader(resetBody("l1", nil))).WithContext(ctx)
	te.mux.ServeHTTP(w, req)
	answer(t, w.ResponseRecorder, 200, "unknown", "fill", "")
	assert.Equal(t, 1, w.n)
}

// Scrolled with a draft: the first press leaves copy mode and shows the draft; only a second press naming it replaces it.
func TestTypedReset_OnlyTheShownTextIsReplaced(t *testing.T) {
	te := newTEnv(t)
	holding(te, heldText, false)
	te.keys.notNow = tmux.ErrPaneBusy
	first := te.reset("p1", nil)
	answer(t, first, 409, "refused", "", "input_not_empty")
	assert.Equal(t, heldText, inputOf(t, first).Input)
	assert.Zero(t, te.keys.n())

	answer(t, te.reset("p2", resetReq{"expected_input": heldText + " "}), 409, "refused", "", "input_not_empty")
	answer(t, te.reset("p3", resetReq{"expected_input": heldText}), 200, "handed", "fill", "")
	assert.Equal(t, 1, te.keys.n())
	var expects []string
	for _, j := range te.fm.jobs {
		expects = append(expects, j.Expect)
	}
	assert.Equal(t, []string{"", heldText + " ", heldText}, expects)
}

// The stage ledger reads a copy of the answer: that copy holds none of the composer text, the App's holds all of it.
func TestTypedReset_TheStageCopyOfTheAnswerHasNoInput(t *testing.T) {
	rec := httptest.NewRecorder()
	sw := &stageWriter{ResponseWriter: rec}
	writeTyped(sw, 409, typedAnswer{Outcome: "refused", Reason: "input_not_empty", Input: heldText, InputTruncated: true})
	assert.Contains(t, rec.Body.String(), heldText)
	assert.NotContains(t, sw.body.String(), heldText)
	stage, reason, _ := stageOfAnswer(sw.status, sw.body.Bytes())
	assert.Equal(t, []string{stageFailed, "input_not_empty"}, []string{stage, reason})
}
