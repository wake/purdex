package agent

import (
	"database/sql"
	"errors"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/store"
)

// interruptBeforeWriteFn runs between the interrupt's read of the sender's
// frame and its ordered write: a seam so a test can let another hook win
// that window. Production never reassigns it.
var interruptBeforeWriteFn = func(*Module) {}

type interruptOutcome int

const (
	interruptNoFrame    interruptOutcome = iota // the sender has no frame: nothing written
	interruptSuperseded                         // a later hook set the status: idle would be older, nothing written
	interruptWritten                            // the frame is idle now
)

// idleInterruptedFrame sets the sender's own frame idle for an Esc
// (PostToolUseFailure with is_interrupt, spec §7). The write is ordered by
// arrival number (store.UpdateHookPath): a hook that arrived after the
// interrupt and already set the status — a new prompt's running, a permission
// ask's waiting — makes it lose. UpdateHookPath does not touch Subagents, and it
// never creates a frame.
func (m *Module) idleInterruptedFrame(req EventRequest, ts int64) (interruptOutcome, error) {
	frame, err := m.frames.GetByIdentity(req.TmuxPaneID, req.SenderPID, req.SenderStartTime)
	if err != nil {
		return 0, err
	}
	if frame == nil {
		return interruptNoFrame, nil
	}
	if m.probeOrch != nil {
		// Same ordering rule as the main path: the hook is authoritative,
		// so the probe grace window opens before the status is written.
		m.probeOrch.recordHookAt(req.TmuxSession)
	}
	interruptBeforeWriteFn(m)
	next := *frame
	next.Status, next.StatusSeq = agentpkg.StatusIdle, req.identitySeq
	next.LastSeenAt = ts
	switch err := m.frames.UpdateHookPath(next); {
	case errors.Is(err, store.ErrHookOutOfOrder):
		return interruptSuperseded, nil
	case errors.Is(err, sql.ErrNoRows):
		return interruptNoFrame, nil
	case err != nil:
		return 0, err
	}
	if frame.ParentFrameID == "" {
		m.setHookTurnEnd(frame.FrameID, hookTurnEnd{seq: req.identitySeq, outcome: agentpkg.OutcomeInterrupted})
	}
	return interruptWritten, nil
}
