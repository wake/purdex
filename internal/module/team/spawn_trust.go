package teammod

// What a timed-out member's pane shows (#4521), for the words of the failure only: it is looked at, never typed into, and it decides
// neither the timeout nor whom the kill reaches.

import (
	"strings"
	"time"
	"unicode"

	"github.com/wake/purdex/internal/agent/probe"
)

// sawTrustDialog is the last-seen state of a member stopped at Claude Code's "Trust this folder?" question.
const sawTrustDialog = "資料夾信任確認畫面"

// paneLookTimeout bounds the look: the timeout still has to free the member's seat.
const paneLookTimeout = 2 * time.Second

// lookAtTimedOutPane is lastSeen, or sawTrustDialog when op's own pane shows that question. The pane's text stays in here.
func (m *Module) lookAtTimedOutPane(op spawnRow, lastSeen string) string {
	id, err := m.paneIdentity(op.PaneID)
	if err != nil || !ownsPane(op, id) || !isTrustDialog(m.paneText(op.PaneID, paneLookTimeout)) {
		return lastSeen
	}
	return sawTrustDialog
}

// isTrustDialog looks for the two answers of the question, not its whole screen, with colours and line wrapping taken out.
func isTrustDialog(screen string) bool {
	flat := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, probe.StripANSI(screen))
	return strings.Contains(flat, "Yes,Itrustthisfolder") && strings.Contains(flat, "No,exit")
}

// paneText is what pane shows now, or "" when it cannot be read within wait: the capture has no context to cancel, so one that hangs is
// left behind.
func (m *Module) paneText(pane string, wait time.Duration) string {
	got := make(chan string, 1)
	go func() {
		text, _ := m.tmux.CapturePaneContent(pane, 0)
		got <- text
	}()
	select {
	case text := <-got:
		return text
	case <-time.After(wait):
		return ""
	}
}
