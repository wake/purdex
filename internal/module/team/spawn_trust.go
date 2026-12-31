package teammod

// What a timed-out member's pane shows (#4521), for the words of the failure only: it is looked at, never typed into, and it decides
// neither the timeout nor whom the kill reaches.

import (
	"context"
	"strings"
	"time"
	"unicode"

	"github.com/wake/purdex/internal/tmux"
)

// sawTrustDialog is the last-seen state of a member stopped at Claude Code's "Trust this folder?" question.
const sawTrustDialog = "資料夾信任確認畫面"

// paneLookTimeout bounds the look: the timeout still has to free the member's seat.
const paneLookTimeout = 2 * time.Second

// paneScreener is the tmux executor's one-invocation read of a pane's identity and text.
type paneScreener interface {
	PaneScreen(ctx context.Context, target, option string) (tmux.PaneIdentity, string, error)
}

var _ paneScreener = (*tmux.RealExecutor)(nil) // else the look silently sees nothing

// lookAtTimedOutPane is lastSeen, or sawTrustDialog when op's own pane shows that question. The pane's text stays in here.
func (m *Module) lookAtTimedOutPane(op spawnRow, lastSeen string) string {
	s, ok := m.tmux.(paneScreener)
	if !ok {
		return lastSeen
	}
	ctx, cancel := context.WithTimeout(m.stopCtx, paneLookTimeout)
	defer cancel()
	id, screen, err := s.PaneScreen(ctx, op.PaneID, spawnTagOption)
	if err != nil || !ownsPane(op, id) || !isTrustDialog(screen) {
		return lastSeen
	}
	return sawTrustDialog
}

// isTrustDialog looks for the two answers of the question, not its whole screen, with line wrapping taken out.
func isTrustDialog(screen string) bool {
	flat := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, screen)
	return strings.Contains(flat, "Yes,Itrustthisfolder") && strings.Contains(flat, "No,exit")
}
