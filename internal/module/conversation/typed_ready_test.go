package conversation

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// P2a-1 A1: the pane is checked (scrolled, moved, new tmux server) before anything is typed.

func TestTypedReady_APaneThatIsNotReadyIsRefusedBeforeAnythingIsTyped(t *testing.T) {
	for _, mode := range []string{"fill", "keys"} {
		for _, c := range []struct {
			err    error
			reason string
		}{{tmux.ErrPaneBusy, "pane_busy"}, {tmux.ErrGenerationMismatch, "generation"}, {tmux.ErrPaneMismatch, "pane_mismatch"}, {errors.New("tmux gone"), "tmux_unavailable"}} {
			t.Run(mode+"/"+c.reason, func(t *testing.T) {
				te := newTEnv(t)
				if mode == "keys" {
					te = keysEnv(t)
				}
				te.keys.notNow = c.err
				answer(t, te.submit("r1", "x"), 409, "refused", "", c.reason)
				assert.Empty(t, te.fm.jobs, "the mod must not be asked to fill")
				assert.Zero(t, te.keys.n(), "no key may go out")
				assert.Equal(t, []keyCall{{sid: "$1", inst: tInst, pane: "%5"}}, te.keys.checks)
				assert.Equal(t, stageFailed, stagesOf(te.mod)["r1"].Stage)
				_, known := te.q.Lookup("r1")
				assert.False(t, known, "nothing was typed, so the id is free to send again")
			})
		}
	}
}

func TestTypedReady_WaitingWinsOverScrolled(t *testing.T) {
	te := newTEnv(t)
	te.light.seq = []string{"waiting"}
	te.keys.notNow = tmux.ErrPaneBusy
	answer(t, te.submit("r1", "x"), 409, "refused", "", "waiting")
	assert.Empty(t, te.keys.checks)
}

// The pane scrolled after the check: the Enter's own guard still declines it and the composer is cleared.
func TestTypedReady_ScrolledAfterTheCheckIsStillStoppedAtEnter(t *testing.T) {
	te := newTEnv(t)
	te.keys.errs = []error{tmux.ErrPaneBusy}
	answer(t, te.submit("r1", "x"), 409, "refused", "", "pane_busy")
	assert.Len(t, te.keys.checks, 1)
	assert.Equal(t, 1, te.fm.count(promptq.KindClearIf))
}
