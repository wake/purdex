package teammod

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// trustDialog is written by hand from the dialog's fixed words (Claude Code 2.1.358), wrapped as a narrow pane shows it.
const trustDialog = "Trust this folder?\n\n /w/PANE-MARKER\n\n" +
	" ❯ No, exit\n   Yes, I trust this\n   folder\n"

// timedOut runs op 1 to its timeout on a host whose hooks work, with content on its pane, and gives the op's view and the log.
func timedOut(t *testing.T, content string, atPoll func(f *fixture)) (*fixture, team.SpawnOp, string) {
	t.Helper()
	f, root := newSpawnFixture(t, 1)
	var log strings.Builder
	f.m.logf = func(s string, a ...any) { fmt.Fprintf(&log, s+"\n", a...) }
	f.m.mu.Lock()
	f.m.modSeen["sid-old"] = helloInfo{ModVersion: "5", Agent: "cc", At: f.clock.Load()}
	f.m.mu.Unlock()
	if content != "" {
		f.tmux.SetPaneContent("%0", content)
	}
	f.m.spawnSleep = func(context.Context, time.Duration) {
		f.clock.Add(61_000)
		if atPoll != nil {
			atPoll(f)
		}
	}
	row := f.runOp(1, root, nil)
	if row.State != team.SpawnFailed || row.Reason != team.SpawnReasonStartTimeout {
		t.Fatalf("op = %+v, want the same reason whatever the pane shows", row)
	}
	op, err := f.m.spawnView(row, "")
	if err != nil {
		t.Fatal(err)
	}
	return f, op, log.String()
}

// #4521: a member stopped at Claude Code's folder question is not a busy host: a retry meets the same question. The detail names the
// folder and what the user does; the pane is only looked at, and its text goes nowhere.
func TestSpawn_TimeoutAtTheTrustDialogSaysSo(t *testing.T) {
	f, op, log := timedOut(t, trustDialog, nil)
	want := "member 停在 Claude Code 的資料夾信任確認：" + op.Cwd + " 還沒有被信任。請使用者在這個目錄開一次 Claude Code 並同意，再重新 spawn；同意之前重試只會再逾時"
	if op.Detail != want {
		t.Errorf("detail\n got %q\nwant %q", op.Detail, want)
	}
	if !strings.Contains(log, "last seen: "+sawTrustDialog) {
		t.Errorf("log = %q, want the fixed words", log)
	}
	if strings.Contains(log+op.Detail, "PANE-MARKER") || strings.Contains(log+op.Detail, "Yes, I") {
		t.Errorf("the pane's text left the comparison: %q %q", log, op.Detail)
	}
	if n := len(f.tmux.KillIfInstanceCalls()); n != 1 {
		t.Errorf("%d kills, want the timeout's one", n)
	}
	if n := len(f.tmux.RawKeysSent()); n != 1 {
		t.Errorf("%d key sends, want only the launch line: nobody answers for the user", n)
	}
}

// Anything else on the pane, or a pane that is not this op's any more, is not guessed about.
func TestSpawn_TimeoutElsewhereKeepsTheOldWords(t *testing.T) {
	for name, c := range map[string]struct {
		content string
		atPoll  func(*fixture)
	}{
		"unreadable pane":     {"", nil},
		"a shell":             {"~/w % claude --model sonnet\n", nil},
		"another dialog":      {"Enable hot reloading?\n 1. Yes\n 2. No, exit\n", nil},
		"only the first half": {"Yes, I trust this folder\n", nil},
		"another server's pane": {trustDialog, func(f *fixture) {
			f.tmux.SetInstance("5151:1700000999")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			_, op, log := timedOut(t, c.content, c.atPoll)
			if !strings.HasPrefix(op.Detail, "主機忙：") || strings.Contains(log, sawTrustDialog) {
				t.Errorf("detail %q, log %q", op.Detail, log)
			}
		})
	}
}

// A POST that reads the op the moment it is failed already gets the trust words: they are kept before the failure is published. The
// timeout's log line is the first thing after its compare-and-set.
func TestSpawn_TrustWordsAreThereWhenTheOpFails(t *testing.T) {
	f, root := newSpawnFixture(t, 1)
	f.tmux.SetPaneContent("%0", trustDialog)
	f.m.spawnSleep = func(context.Context, time.Duration) { f.clock.Add(61_000) }
	detail := ""
	f.m.logf = func(s string, a ...any) {
		if !strings.Contains(fmt.Sprintf(s, a...), "failed: "+team.SpawnReasonStartTimeout) {
			return
		}
		row, _, _ := f.m.store.GetSpawnOp(spawnID(1))
		op, _ := f.m.spawnView(row, "")
		detail = op.Detail
	}
	f.runOp(1, root, nil)
	if !strings.HasPrefix(detail, "member 停在 Claude Code 的資料夾信任確認") {
		t.Fatalf("detail at the failure = %q", detail)
	}
}

// ctxPane keeps the context the look was given, and its state at that moment (the look cancels it on the way out).
type ctxPane struct {
	tmuxOps
	ctx context.Context
	err error
}

func (p *ctxPane) PaneScreen(ctx context.Context, _, _ string) (tmux.PaneIdentity, string, error) {
	p.ctx, p.err = ctx, ctx.Err()
	return tmux.PaneIdentity{}, "", context.DeadlineExceeded
}

// The look cannot hold the timeout, which still has to free the seat, nor a daemon that stops.
func TestLookAtTimedOutPane_IsBoundedAndEndsWithStop(t *testing.T) {
	stop, cancel := context.WithCancel(context.Background())
	cancel()
	p := &ctxPane{}
	if got := (&Module{tmux: p, stopCtx: stop}).lookAtTimedOutPane(spawnRow{PaneID: "%0"}, "x"); got != "x" {
		t.Errorf("last seen = %q from an unreadable pane", got)
	}
	if p.ctx == nil || p.err != context.Canceled {
		t.Fatal("a stopped daemon still looks")
	}
	p = &ctxPane{}
	(&Module{tmux: p, stopCtx: context.Background()}).lookAtTimedOutPane(spawnRow{PaneID: "%0"}, "x")
	if at, ok := p.ctx.Deadline(); !ok || time.Until(at) > paneLookTimeout {
		t.Fatalf("deadline %v %v, want one within %v", at, ok, paneLookTimeout)
	}
}

// stoppingPane is a look during which the daemon begins to stop.
type stoppingPane struct {
	*tmux.FakeExecutor
	stop context.CancelFunc
}

func (p stoppingPane) PaneScreen(ctx context.Context, _, _ string) (tmux.PaneIdentity, string, error) {
	p.stop()
	return tmux.PaneIdentity{}, "", ctx.Err()
}

// A daemon that stops during the look leaves the op to the next boot, as at any other poll: it neither fails it nor kills its session.
func TestSpawn_StopDuringTheLookLeavesTheOpRunning(t *testing.T) {
	f, root := newSpawnFixture(t, 1)
	f.m.tmux = stoppingPane{f.tmux, f.m.stopCancel}
	f.m.spawnSleep = func(context.Context, time.Duration) { f.clock.Add(61_000) }
	if op := f.runOp(1, root, nil); op.State != team.SpawnRunning || op.Step != team.StepLaunched || len(f.tmux.KillIfInstanceCalls()) != 0 {
		t.Fatalf("op %s at %s, kills %+v", op.State, op.Step, f.tmux.KillIfInstanceCalls())
	}
}
