package agent

import (
	"context"
	"testing"

	"github.com/wake/purdex/internal/tmux"
)

// P1 T2: which conversation a tmux session runs now: the session id of its live Claude Code root frame.

func TestRootSession_LiveCCFrame(t *testing.T) {
	m := newRunningModule(t)
	seedIdentityFrame(t, m, "%5", "cc", 100, "t100", 42, "sess-1", "/w/a")
	withProcessTree(t, map[int]int{100: 200, 200: 1})
	withLivePids(t, map[int]string{100: "t100"})
	sid, found, err := m.RootSession(context.Background(), codeOf(t, "$0"))
	if err != nil || !found || sid != "sess-1" {
		t.Fatalf("sid=%q found=%v err=%v, want sess-1 true nil", sid, found, err)
	}
}

func TestRootSession_NoFrameIsNotFound(t *testing.T) {
	m := newRunningModule(t)
	sid, found, err := m.RootSession(context.Background(), codeOf(t, "$0"))
	if err != nil || found || sid != "" {
		t.Fatalf("sid=%q found=%v err=%v, want empty false nil", sid, found, err)
	}
}

func TestRootSession_CodexFrameDoesNotCount(t *testing.T) {
	m := newRunningModule(t)
	seedIdentityFrame(t, m, "%5", "codex", 100, "t100", 42, "sess-x", "/w/a")
	withProcessTree(t, map[int]int{100: 200, 200: 1})
	withLivePids(t, map[int]string{100: "t100"})
	sid, found, err := m.RootSession(context.Background(), codeOf(t, "$0"))
	if err != nil || found || sid != "" {
		t.Fatalf("sid=%q found=%v err=%v, want empty false nil", sid, found, err)
	}
}

// A newer root frame of another agent in a sibling pane wins the session-wide owner, and must not hide the live Claude Code
// conversation: the launch would read "nothing runs here" and try to start a second one.
func TestRootSession_NewerCodexInASiblingPaneDoesNotHideCC(t *testing.T) {
	m := newRunningModule(t)
	attachPane(m.tmux.(*tmux.FakeExecutor), "%6", "$0", "300")
	seedIdentityFrame(t, m, "%5", "cc", 100, "t100", 42, "sess-1", "/w/a")
	seedIdentityFrame(t, m, "%6", "codex", 110, "t110", 99, "sess-x", "/w/a")
	withProcessTree(t, map[int]int{100: 200, 200: 1, 110: 300, 300: 1})
	withLivePids(t, map[int]string{100: "t100", 110: "t110"})
	sid, found, err := m.RootSession(context.Background(), codeOf(t, "$0"))
	if err != nil || !found || sid != "sess-1" {
		t.Fatalf("sid=%q found=%v err=%v, want sess-1 true nil", sid, found, err)
	}
}
