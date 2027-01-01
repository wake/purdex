package conversation

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// P2a-1 A2: a repeat of the id answers what the first answer said, whether the composer could be cleared or not.

// tombstoned ages the row out of the ledger (any later submit sweeps), leaving its tombstone.
func (te *tenv) tombstoned(t *testing.T, id string) {
	t.Helper()
	te.skew.Store(int64(promptq.LedgerTTL + time.Minute))
	te.fm.onFill = nil
	te.light.seq = []string{"idle"}
	te.mod.tune.now = nil
	te.mod.td.q = te.q
	require.Equal(t, 200, te.submit("sweeper", "y").Code)
	_, ok := te.q.Lookup(id)
	require.True(t, ok, "the tombstone")
}

func TestTypedCleanup_EveryReasonIsReplayedAsItWas(t *testing.T) {
	setups := map[string]func(*tenv){
		"stale":             func(te *tenv) { te.mod.tune.now = func() time.Time { return time.Now().Add(2 * time.Second) } },
		"light_unavailable": func(te *tenv) { te.light.seq = []string{"idle", "!"} },
		"waiting":           func(te *tenv) { te.light.seq = []string{"idle", "waiting"} },
		"conflict":          func(te *tenv) { te.mod.td.q = failEntering{te.q} },
		"pane_busy":         func(te *tenv) { te.keys.errs = []error{tmux.ErrPaneBusy} },
		"generation":        func(te *tenv) { te.keys.errs = []error{tmux.ErrGenerationMismatch} },
		"pane_mismatch":     func(te *tenv) { te.keys.errs = []error{tmux.ErrPaneMismatch} },
	}
	for reason, setup := range setups {
		for _, stuck := range []bool{false, true} {
			name, want, mode, stage := reason, reason, "", stageFailed
			if stuck { // both clean-ups fail: our text may still be in the composer, whatever stopped the Enter
				name, want, mode, stage = reason+"/stuck", "text_left_in_terminal", "fill", stageUnknown
			}
			t.Run(name, func(t *testing.T) {
				te := newTEnv(t)
				setup(te)
				if stuck {
					te.fm.onClear = func(int) promptq.Outcome {
						return promptq.Outcome{Status: promptq.Dropped, Reason: "not_ours"}
					}
				}
				check := func(w *httptest.ResponseRecorder, what string) {
					t.Helper()
					t.Log(what)
					answer(t, w, 409, "refused", mode, want)
					got := stagesOf(te.mod)["c1"]
					assert.Equal(t, stage, got.Stage, what)
					assert.Equal(t, want, got.Reason, what)
					assert.Equal(t, "fill", got.Mode, what)
				}
				check(te.submit("c1", "x"), "first answer")
				row := phaseOf(t, te.q, "c1")
				assert.Equal(t, promptq.PhaseCleared, row.Phase)
				stored := reason
				if stuck {
					stored = "cleanup_gave_up"
				}
				assert.Equal(t, stored, row.Reason)
				check(te.submit("c1", "x"), "replay from the row")
				te.tombstoned(t, "c1")
				assert.Equal(t, stored, phaseOf(t, te.q, "c1").Reason, "tombstone")
				check(te.submit("c1", "x"), "replay from the tombstone")
				assert.Equal(t, 2, te.fm.count(promptq.KindFill), "c1 and the sweeper only: a replay never types")
			})
		}
	}
}

// A row the sweep evicted while tmux hung: nothing is left to clear it with, so our text may still be in the composer.
func TestTypedCleanup_ARowSweptBeforeTheCleanupIsNotCalledClean(t *testing.T) {
	te := newTEnv(t)
	te.keys.errs = []error{tmux.ErrPaneBusy}
	te.keys.onCall = func(keyCall) {
		te.skew.Store(int64(promptq.OpenTypedMaxAge + time.Minute))
		_, _ = te.q.SubmitFill(context.Background(), "other-session", "sweeper", "y", "") // any later submit sweeps
	}
	answer(t, te.submit("sw1", "x"), 409, "refused", "fill", "text_left_in_terminal")
	assert.Zero(t, te.fm.count(promptq.KindClearIf), "the row is gone: no clear can be asked for")
	answer(t, te.submit("sw1", "x"), 200, "unknown", "fill", "")
	assert.Equal(t, 1, te.fm.count(promptq.KindFill), "a replay never fills again")
}

// settledEntering settles the row some other way, then refuses the Enter mark: ClearFilled then answers not_clearable.
type settledEntering struct {
	TypedQueue
	settle func(id string) error
}

func (q settledEntering) MarkEntering(id string) error {
	if err := q.settle(id); err != nil {
		return err
	}
	return promptq.ErrBadTransition
}

func TestTypedCleanup_ARowAlreadySettledIsCleanUnlessItGaveUp(t *testing.T) {
	te := newTEnv(t)
	te.mod.td.q = settledEntering{te.q, func(id string) error { return te.q.MarkCleared(id, "") }}
	answer(t, te.submit("as1", "x"), 409, "refused", "", "conflict")
	te2 := newTEnv(t)
	te2.mod.td.q = settledEntering{te2.q, te2.q.MarkGaveUp}
	answer(t, te2.submit("as2", "x"), 409, "refused", "fill", "text_left_in_terminal")
}
