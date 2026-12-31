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

// trustDialog is written by hand from the dialog's fixed words, coloured and wrapped as a narrow pane shows it.
const trustDialog = "\x1b[1mTrust this folder?\x1b[0m\n\n /w/PANE-MARKER\n\n" +
	" \x1b[36m❯ 1. Yes, I \x1b[1mtrust\x1b[0m this\n      folder\x1b[0m\n   2. No, exit\n\n Enter to confirm\n"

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

type hungPane struct {
	tmuxOps
	release chan struct{}
}

func (h hungPane) CapturePaneContent(string, int) (string, error) {
	<-h.release
	return trustDialog, nil
}

// A tmux that does not answer cannot hold the timeout, which still has to free the seat.
func TestPaneText_IsBounded(t *testing.T) {
	h := hungPane{tmuxOps: tmux.NewFakeExecutor(), release: make(chan struct{})}
	defer close(h.release)
	got := make(chan string, 1)
	go func() { got <- (&Module{tmux: h}).paneText("%0", 10*time.Millisecond) }()
	select {
	case text := <-got:
		if text != "" {
			t.Fatalf("got %d bytes from a pane that never answered", len(text))
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still waiting for a pane that never answers")
	}
}
