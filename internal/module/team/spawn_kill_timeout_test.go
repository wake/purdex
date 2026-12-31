package teammod

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// hungKiller is a tmux that never answers a kill: a bounded one ends at its deadline, as RealExecutor's does (#4526,
// internal/tmux/kill_session_deadline_test.go), and one without a deadline fails the test. Nothing is ever killed.
type hungKiller struct {
	*tmux.FakeExecutor
	t        *testing.T
	deadline time.Duration
	started  chan struct{} // one per kill
}

func hangKills(f *fixture) *hungKiller {
	h := &hungKiller{FakeExecutor: f.tmux, t: f.t, deadline: 50 * time.Millisecond, started: make(chan struct{}, 10)}
	f.m.tmux = h
	return h
}

func (h *hungKiller) KillSessionIfInstance(string, string) (bool, error) {
	h.t.Error("a kill without a deadline: against a hung tmux it never returns")
	return false, errors.New("unbounded kill")
}

func (h *hungKiller) KillSessionIfTagged(a, b, _, _ string) (bool, error) {
	return h.KillSessionIfInstance(a, b)
}

func (h *hungKiller) KillSessionIfTaggedBounded(a, b, _, _ string) (bool, error) {
	return h.KillSessionIfInstanceBounded(a, b)
}

func (h *hungKiller) KillSessionIfInstanceBounded(string, string) (bool, error) {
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
	hung := hangKills(f)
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

// An end or a void whose kill times out is not answered: the lead host sends it again.
func TestSpawnKill_AHungTmuxMakesARemoteEndAndVoidRetryable(t *testing.T) {
	for name, cmd := range map[string]team.TeamCommand{"end": endOf(cmdUUID3, "team-L"), "void": voidOf(cmdUUID2, cmdUUID1)} {
		t.Run(name, func(t *testing.T) {
			f, root := remoteSpawnFixture(t)
			hung := hangKills(f)
			waitReached, releaseRunner := holdAt(f, team.StepLaunched)
			if code, body := f.postCmd(leadPrincipal(), spawnCommand(cmdUUID1, root)); code != http.StatusOK {
				t.Fatalf("spawn = %d %s", code, body)
			}
			waitReached()
			if code, body := f.postCmd(leadPrincipal(), cmd); code != http.StatusServiceUnavailable {
				t.Errorf("%s = %d %s, want 503", name, code, body)
			}
			if n := len(hung.started); n != 1 {
				t.Errorf("kills = %d, want 1", n)
			}
			releaseRunner()
			f.m.spawnWG.Wait()
		})
	}
}

func TestSpawnKill_AHungTmuxDoesNotHoldTheOrphanSweep(t *testing.T) {
	f, root := newSpawnFixture(t, 4)
	failed := f.acceptOp(1, root, nil)
	if _, err := f.m.store.FailSpawnOp(failed, team.SpawnReasonAbandoned, f.clock.Load()); err != nil {
		t.Fatal(err)
	}
	f.taggedSession("orphan-failed", failed)
	hung := hangKills(f)
	f.m.reapOrphanSpawnSessions()
	if n := len(hung.started); n != 1 {
		t.Errorf("kills = %d, want 1", n)
	}
}

// noBoundedKill fails the test when a kill whose answer someone acts on runs with a deadline.
type noBoundedKill struct {
	*tmux.FakeExecutor
	t *testing.T
}

func (n noBoundedKill) KillSessionIfInstanceBounded(a, b string) (bool, error) {
	n.t.Error("closing a member has a deadline: a timeout gives the member back as active, it can be released, and the late kill then ends a session that is no longer the team's (#4526)")
	return n.KillSessionIfInstance(a, b)
}

func TestSpawnKill_ClosingAMemberHasNoDeadline(t *testing.T) {
	f, root := newTeamFixture(t, 1)
	m1 := f.member(1, root, "sid-m1", "w-one", nil)
	f.m.tmux = noBoundedKill{f.tmux, t}
	if code, mem, e := f.kill("/tmp/10.sock", m1.Ref); code != http.StatusOK || mem.State != team.MemberKilled {
		t.Fatalf("kill = %d %+v %+v", code, mem, e)
	}
}
