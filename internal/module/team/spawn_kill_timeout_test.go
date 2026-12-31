package teammod

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// hungKiller is a tmux whose conditional kill never answers: each one ends at its deadline, as RealExecutor's does (#4526,
// internal/tmux/kill_session_deadline_test.go). Nothing is ever killed.
type hungKiller struct {
	*tmux.FakeExecutor
	deadline time.Duration
	started  chan struct{} // one per kill
}

func (h *hungKiller) KillSessionIfInstance(string, string) (bool, error) {
	h.started <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), h.deadline)
	defer cancel()
	<-ctx.Done()
	return false, fmt.Errorf("tmux if-shell kill-session: %w", ctx.Err())
}

// Stop joins the spawn runners. With a tmux that never answers the kill, the runner's abort and its one reap each end at their
// deadline and nothing tries again: Stop returns, and the log names the op and the reason only.
func TestSpawnKill_AHungTmuxDoesNotHoldStop(t *testing.T) {
	f, root := newSpawnFixture(t, 2)
	f.register("%0", "sid-m1")
	hung := &hungKiller{FakeExecutor: f.tmux, deadline: 50 * time.Millisecond, started: make(chan struct{}, 10)}
	f.m.tmux = hung
	var mu sync.Mutex
	var lines []string
	f.m.logf = func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, fmt.Sprintf(format, args...))
	}
	f.m.store.failSpawnDone = func() error { return errors.New("injected: done not written") }
	id := f.acceptOp(1, root, nil)
	f.m.startSpawn(id)
	select {
	case <-hung.started: // the abort's kill is out
	case <-time.After(10 * time.Second):
		t.Fatal("the runner never reached its kill")
	}
	stopped := make(chan struct{})
	go func() { _ = f.m.Stop(context.Background()); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("Stop did not return while tmux was not answering")
	}
	if more := len(hung.started); more != 1 {
		t.Fatalf("kills after the first = %d, want the runner's one reap", more)
	}
	op, _, _ := f.m.store.GetSpawnOp(id)
	if op.State != team.SpawnFailed || op.Reason != team.SpawnReasonAbandoned {
		t.Fatalf("op = %+v, want failed abandoned", op)
	}
	mu.Lock()
	defer mu.Unlock()
	want := "[team] spawn " + id + ": kill_timeout"
	n := 0
	for _, l := range lines {
		if l == want {
			n++
		} else if strings.Contains(l, "not killed") {
			t.Errorf("a timeout logged as a session that moved or is gone: %q", l)
		}
	}
	if n != 2 {
		t.Errorf("%q logged %d times, want once per kill: %q", want, n, lines)
	}
}
