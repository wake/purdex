package tmux_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/wake/purdex/internal/tmux"
)

// #4526: a tmux that never answers must not hold the caller of a conditional kill. The kill ends at its deadline as "unknown":
// not killed, and NOT "the session is gone" (callers take ErrNoSession for done). The client it forked is waited for.
func TestConditionalKill_AHungTmuxEndsAtTheDeadline(t *testing.T) {
	kills := map[string]func() (bool, error){
		"by instance": func() (bool, error) {
			return (&tmux.RealExecutor{}).KillSessionIfInstance("$3", "4471:1788740000")
		},
		"by tag": func() (bool, error) {
			return (&tmux.RealExecutor{}).KillSessionIfTagged("$3", "4471:1788740000", "@pdx_spawn_op", "00000000-0000-4000-8000-000000000001")
		},
	}
	for name, kill := range kills {
		t.Run(name, func(t *testing.T) {
			_, pidFile := installSleepingTmux(t)
			tmux.SetKillDeadline(t, readDeadline)
			start := time.Now()
			killed, err := kill()
			if took := time.Since(start); took > readBound {
				t.Errorf("the kill took %v, want at most %v", took, readBound)
			}
			if killed {
				t.Error("a kill nobody answered reported as killed")
			}
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("err = %v, want it to wrap context.DeadlineExceeded", err)
			}
			if errors.Is(err, tmux.ErrNoSession) {
				t.Errorf("err = %v: a timeout must not read as a session that is gone", err)
			}
			assertChildReaped(t, pidFile)
		})
	}
}

// A busy host answers late: the deadline is not below the 5 s the other tmux calls without a caller's deadline have.
func TestConditionalKill_DeadlineIsNotShort(t *testing.T) {
	if d := tmux.KillDeadline(); d < 4*time.Second || d > 5*time.Second {
		t.Fatalf("deadline = %v, want 5s", d)
	}
}
