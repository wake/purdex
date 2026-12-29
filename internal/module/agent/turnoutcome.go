package agent

import (
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// What the hooks say about how each root frame's last turn ended, kept by
// frame id under modMu (as hookbackground.go). An empty outcome still holds
// its stamp, so a hook that verified slower cannot overwrite a newer one: seq is
// taken as the event arrives (EventRequest.identitySeq), before verification.

type hookTurnEnd struct {
	seq     int64
	at      time.Time // when the hook arrived, on the clock the mod's events are compared with
	outcome string
	failure *agentpkg.TurnFailure
}

const (
	failureKindMaxRunes    = 64
	failureMessageMaxRunes = 200
)

func truncateRunes(s string, max int) string {
	if r := []rune(s); len(r) > max {
		return string(r[:max])
	}
	return s
}

// noteHookTurn is noteHookBackground plus the conclusion of a hook that was
// just applied to the sender's frame. A PostToolUseFailure interrupt is noted
// by idleInterruptedFrame instead (that path returns before this one).
func (m *Module) noteHookTurn(req EventRequest, lifecycle agentpkg.LifecycleEventKind, result agentpkg.DeriveResult, ts int64, recv time.Time) {
	m.noteHookBackground(req, lifecycle, ts)
	if m.frames == nil || !result.Valid || result.Status == "" || isSubagentStopFailure(lifecycle, result) {
		return
	}
	// An idle_prompt follows an Esc by a minute and must not wipe it; one that
	// waits on the person is a turn under way.
	if result.Status == agentpkg.StatusIdle && (req.PurdexName == "PdxNotification" || req.PurdexName == "Notification") {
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
	end := hookTurnEnd{seq: req.identitySeq, at: recv}
	switch {
	case req.PurdexName == "PdxInterrupt",
		req.AgentType == "opencode" && req.PurdexName == "PdxStopFailure" && result.Status == agentpkg.StatusIdle:
		end.outcome = agentpkg.OutcomeInterrupted
	case req.PurdexName == "PdxStopFailure" && result.Status == agentpkg.StatusError:
		end.outcome = agentpkg.OutcomeFailed
		end.failure = &agentpkg.TurnFailure{
			Kind:    truncateRunes(strFromDetail(result.Detail, "error"), failureKindMaxRunes),
			Message: truncateRunes(strFromDetail(result.Detail, "error_details"), failureMessageMaxRunes),
		}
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
	if cur, ok := m.hookTurnEnds[frameID]; ok && e.seq <= cur.seq {
		return
	}
	if m.hookTurnEnds == nil {
		m.hookTurnEnds = make(map[string]hookTurnEnd)
	}
	m.hookTurnEnds[frameID] = e
}

// turnOutcome is the conclusion a pane showing status may carry. A failure's
// reason only the hooks have, so it is theirs whether or not a mod is live,
// unless the mod has seen a turn begin since that hook.
// An interrupt is the live mod's to say (mod non-nil); under a hook edge the
// mod's may be the previous turn's, so nothing is claimed.
func turnOutcome(status agentpkg.Status, mod *modLight, edged bool, hook hookTurnEnd) (string, *agentpkg.TurnFailure) {
	switch {
	case status == agentpkg.StatusError && hook.outcome == agentpkg.OutcomeFailed && (mod == nil || !hook.at.Before(mod.turnStartedAt)):
		return hook.outcome, hook.failure
	case status != agentpkg.StatusIdle || edged:
		return "", nil
	case mod != nil && mod.interrupted, mod == nil && hook.outcome == agentpkg.OutcomeInterrupted:
		return agentpkg.OutcomeInterrupted, nil
	}
	return "", nil
}

// clampTurnFields drops a conclusion that no longer fits the frame's status:
// the handler's degraded path turns a built frame into a clear one.
func clampTurnFields(n *agentpkg.NormalizedEvent) {
	if n.Status != string(agentpkg.StatusRunning) {
		n.StaleMs = 0
	}
	want := map[string]agentpkg.Status{agentpkg.OutcomeInterrupted: agentpkg.StatusIdle, agentpkg.OutcomeFailed: agentpkg.StatusError}
	if n.Outcome != "" && n.Status != string(want[n.Outcome]) {
		n.Outcome, n.Failure = "", nil
	}
}
