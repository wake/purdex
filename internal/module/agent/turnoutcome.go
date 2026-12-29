package agent

import (
	agentpkg "github.com/wake/purdex/internal/agent"
)

// What the hooks say about how each root frame's last turn ended, kept by
// frame id under modMu (as hookbackground.go). An empty outcome still holds
// its stamp, so a hook delivered late cannot overwrite a newer one.

type hookTurnEnd struct {
	ts      int64
	outcome string
	failure *agentpkg.TurnFailure
}

const failureMessageMaxRunes = 200

// noteHookTurn is noteHookBackground plus the conclusion of a hook that was
// just applied to the sender's frame. A PostToolUseFailure interrupt is noted
// by idleInterruptedFrame instead (that path returns before this one).
func (m *Module) noteHookTurn(req EventRequest, lifecycle agentpkg.LifecycleEventKind, result agentpkg.DeriveResult, ts int64) {
	m.noteHookBackground(req, lifecycle, ts)
	if m.frames == nil || !result.Valid || result.Status == "" || isSubagentStopFailure(lifecycle, result) {
		return
	}
	// An idle_prompt follows an Esc by a minute and must not wipe it.
	if req.PurdexName == "PdxNotification" || req.PurdexName == "Notification" {
		return
	}
	// OpenCode reports a second idle after an abort, and each hook is its own
	// process, so that Stop may land on either side of the abort: it says
	// nothing, not even a stamp. The next running clears.
	if req.AgentType == "opencode" && req.PurdexName == "PdxStop" {
		return
	}
	// A SessionEnd that ended the frame forgot its conclusion already; one that
	// did not belongs to an older run.
	if result.Status == agentpkg.StatusClear {
		return
	}
	end := hookTurnEnd{ts: ts}
	switch {
	case req.PurdexName == "PdxInterrupt",
		req.AgentType == "opencode" && req.PurdexName == "PdxStopFailure" && result.Status == agentpkg.StatusIdle:
		end.outcome = agentpkg.OutcomeInterrupted
	case req.PurdexName == "PdxStopFailure" && result.Status == agentpkg.StatusError:
		message := []rune(strFromDetail(result.Detail, "error_details"))
		if len(message) > failureMessageMaxRunes {
			message = message[:failureMessageMaxRunes]
		}
		end.outcome = agentpkg.OutcomeFailed
		end.failure = &agentpkg.TurnFailure{Kind: strFromDetail(result.Detail, "error"), Message: string(message)}
	}
	frame, err := m.frames.GetByIdentity(req.TmuxPaneID, req.SenderPID, req.SenderStartTime)
	if err != nil || frame == nil || frame.ParentFrameID != "" {
		return
	}
	m.setHookTurnEnd(frame.FrameID, end)
}

// setHookTurnEnd stores e unless the frame already holds one as new as it.
func (m *Module) setHookTurnEnd(frameID string, e hookTurnEnd) {
	if frameID == "" {
		return
	}
	m.modMu.Lock()
	defer m.modMu.Unlock()
	if cur, ok := m.hookTurnEnds[frameID]; ok && e.ts <= cur.ts {
		return
	}
	if m.hookTurnEnds == nil {
		m.hookTurnEnds = make(map[string]hookTurnEnd)
	}
	m.hookTurnEnds[frameID] = e
}
