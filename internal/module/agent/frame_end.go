package agent

import (
	"log"

	"github.com/wake/purdex/internal/store"
)

// The reads and cleanup that follow a successful claim, as seams so tests can
// fail them AFTER the delete. Production never reassigns them.
var (
	eventsDeleteFn         = func(m *Module, sessionName string) error { return m.events.Delete(sessionName) }
	projectionForSessionFn = func(m *Module, code, sessionName string) (*SessionProjection, error) {
		return m.projectionForSessionCode(code, sessionName)
	}
	projectPaneFn = func(m *Module, paneID string) (*SessionProjection, error) { return m.projectPane(paneID) }
	// stampTmuxInstanceFn records the generation on a root frame, a seam so a test can fail it.
	stampTmuxInstanceFn = func(m *Module, frameID, instance string) error {
		return m.frames.SetTmuxInstance(frameID, instance)
	}
	// claimDeleteFn is the claim itself, a seam so a test can make a caller
	// lose it without staging the race.
	claimDeleteFn = func(m *Module, frameID, sessionID string, end *store.RunEnd) (bool, error) {
		return m.frames.ClaimEnd(frameID, sessionID, end)
	}
)

// logAfterClaim records a failure that happened after an exit was claimed. The
// exit is still sent (degraded) — see afterFrameCleared and the SessionEnd
// path — so this is the only trace the failure leaves besides the error the
// caller returns.
func logAfterClaim(where string, frameID string, err error) {
	log.Printf("[agent] exit_cleanup_failed: where=%s frame=%s err=%v", where, frameID, err)
}

// claimFrameEnd is the ONE place a frame's run is ended, shared by the
// SessionEnd hook and the pid sweep (agent-last-state, #1381).
//
// It claims the frame with a conditional delete (store.ClaimDelete): of two
// callers ending the same frame at once, exactly one removes the row, and only
// that one gets the exit envelope back. The other gets (nil, false) and must
// send no exit — otherwise a late process-dead could overwrite a session-end,
// or one exit be delivered twice.
//
// requireSessionID narrows the claim to one run (see ClaimDelete): the
// SessionEnd path passes its payload's session id, so a late SessionEnd of an
// older run cannot delete the frame a newer run's SessionStart has taken over.
// A resume reuses the session id, so the claim also needs that no SessionStart
// arrived after this end (end.Seq, see store.ClaimEnd).
// The sweep passes "": a dead process has no newer run.
//
// exit is built by the caller from its pre-delete snapshot (nil for a child
// frame) and is returned only on a successful claim.
//
// end, when non-nil, asks the claim to record the session's last agent run IN THE SAME TRANSACTION as the delete
// (NA-0a): the SessionEnd passes it, the sweep passes nil. Only the caller that wins the delete writes, and the
// store records a root frame only, with the frame's own tmux generation.
func (m *Module) claimFrameEnd(frame store.Frame, requireSessionID string, exit *Exit, end *store.RunEnd) (*Exit, bool, error) {
	claimed, err := claimDeleteFn(m, frame.FrameID, requireSessionID, end)
	if err != nil || !claimed {
		return nil, false, err
	}
	// The frame is gone, and so is whatever background symbol its last Stop
	// reported (before the callers project and emit the new state).
	m.forgetHookBackground(frame.FrameID)
	m.forgetHookEdge(frame.FrameID)
	m.bumpTmuxGen()
	return exit, true, nil
}
