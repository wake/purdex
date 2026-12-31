package tmux_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/wake/purdex/internal/tmux"
)

// #4526: a tmux that never answers must not hold the caller of a conditional kill. The kill ends at its deadline as "unknown":
// not killed, and NOT "the session is gone" (callers take ErrNoSession for done). The client it forked is waited for.
func TestConditionalKill_AHungTmuxEndsAtTheDeadline(t *testing.T) {
	kills := map[string]func() (bool, error){
		"by instance": func() (bool, error) {
			return (&tmux.RealExecutor{}).KillSessionIfInstanceBounded("$3", "4471:1788740000")
		},
		"by tag": func() (bool, error) {
			return (&tmux.RealExecutor{}).KillSessionIfTaggedBounded("$3", "4471:1788740000", "@pdx_spawn_op", "00000000-0000-4000-8000-000000000001")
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

// Something the client left behind holds its output open (here a sleep that ends by itself): the kill does not wait for it.
func TestConditionalKill_AHeldPipeDoesNotOutliveTheDeadline(t *testing.T) {
	held := filepath.Join(t.TempDir(), "held")
	stubTmux(t, fmt.Sprintf("#!/bin/sh\n[ -n \"$PDX_FAKE_TMUX_WARM\" ] && exit 0\nsleep 3 &\necho $! > %q\nexec sleep 3\n", held))
	warm := exec.Command("tmux") // the fake: the first exec of a new script can outlast the deadline (installSleepingTmux)
	warm.Env = append(os.Environ(), "PDX_FAKE_TMUX_WARM=1")
	if err := warm.Run(); err != nil {
		t.Fatalf("warm-up run of the fake tmux: %v", err)
	}
	tmux.SetKillDeadline(t, readDeadline)
	start := time.Now()
	_, err := (&tmux.RealExecutor{}).KillSessionIfInstanceBounded("$3", "4471:1788740000")
	if took := time.Since(start); took > readBound {
		t.Errorf("the kill took %v, want at most %v", took, readBound)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, want it to wrap context.DeadlineExceeded", err)
	}
	if _, err := os.Stat(held); err != nil {
		t.Errorf("nothing held the pipe, so this proved nothing: %v", err)
	}
}

// A busy host answers late: the deadline is not below the 5 s the other tmux calls without a caller's deadline have.
func TestConditionalKill_DeadlineIsNotShort(t *testing.T) {
	if d := tmux.KillDeadline(); d < 4*time.Second || d > 5*time.Second {
		t.Fatalf("deadline = %v, want 5s", d)
	}
}

// tmux said the session is gone and then hung: that answer stands, it is not a timeout.
func TestConditionalKill_AGoneSessionSaidBeforeTheDeadlineStands(t *testing.T) {
	stubTmux(t, "#!/bin/sh\n[ -n \"$PDX_FAKE_TMUX_WARM\" ] && exit 0\necho \"can't find session: x\" >&2\nexec sleep 3\n")
	warm := exec.Command("tmux")
	warm.Env = append(os.Environ(), "PDX_FAKE_TMUX_WARM=1")
	if err := warm.Run(); err != nil {
		t.Fatalf("warm-up run of the fake tmux: %v", err)
	}
	tmux.SetKillDeadline(t, readDeadline)
	if killed, err := (&tmux.RealExecutor{}).KillSessionIfInstanceBounded("$3", "4471:1788740000"); killed || !errors.Is(err, tmux.ErrNoSession) {
		t.Errorf("= %v, %v, want ErrNoSession", killed, err)
	}
}

// The plain kills take as long as tmux takes: their callers act on the answer, and a timeout has none (#4526).
func TestConditionalKill_ThePlainOnesHaveNoDeadline(t *testing.T) {
	stubTmux(t, "#!/bin/sh\nexec sleep 1\n")
	tmux.SetKillDeadline(t, 50*time.Millisecond)
	r := &tmux.RealExecutor{}
	if killed, err := r.KillSessionIfInstance("$3", "4471:1788740000"); err != nil || !killed {
		t.Errorf("by instance = %v, %v, want the answer tmux gave after the deadline", killed, err)
	}
	if killed, err := r.KillSessionIfTagged("$3", "4471:1788740000", "@pdx_spawn_op", "00000000-0000-4000-8000-000000000001"); err != nil || !killed {
		t.Errorf("by tag = %v, %v, want the answer tmux gave after the deadline", killed, err)
	}
}

// A deadline changes nothing else: the same invocation, and the same reading of a refusal and of a session that is gone.
func TestConditionalKill_BoundedSendsAndReadsTheSame(t *testing.T) {
	const op = "00000000-0000-4000-8000-000000000001"
	r := &tmux.RealExecutor{}
	args := filepath.Join(t.TempDir(), "args")
	for answer, script := range map[string]string{
		"killed":  "",
		"refused": "echo pdx-generation-refused\n",
		"gone":    "echo \"can't find session: \\$3\" >&2\nexit 1\n",
	} {
		stubTmux(t, fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$@\" > %q\n%s", args, script))
		sent := func(kill func() (bool, error)) (string, bool, error) {
			killed, err := kill()
			b, rerr := os.ReadFile(args)
			if rerr != nil {
				t.Fatal(rerr)
			}
			return string(b), killed, err
		}
		for name, pair := range map[string][2]func() (bool, error){
			"by instance": {
				func() (bool, error) { return r.KillSessionIfInstance("$3", "4471:1788740000") },
				func() (bool, error) { return r.KillSessionIfInstanceBounded("$3", "4471:1788740000") },
			},
			"by tag": {
				func() (bool, error) { return r.KillSessionIfTagged("$3", "4471:1788740000", "@pdx_spawn_op", op) },
				func() (bool, error) {
					return r.KillSessionIfTaggedBounded("$3", "4471:1788740000", "@pdx_spawn_op", op)
				},
			},
		} {
			pArgs, pKilled, pErr := sent(pair[0])
			bArgs, bKilled, bErr := sent(pair[1])
			if pArgs != bArgs || pKilled != bKilled || fmt.Sprint(pErr) != fmt.Sprint(bErr) || pKilled != (answer == "killed") || errors.Is(bErr, tmux.ErrNoSession) != (answer == "gone") {
				t.Errorf("%s, %s:\nplain   %q %v %v\nbounded %q %v %v", answer, name, pArgs, pKilled, pErr, bArgs, bKilled, bErr)
			}
		}
	}
}
