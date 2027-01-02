package teammod

import (
	"context"
	"fmt"
	"strings"
	"sync"

	peersmod "github.com/wake/purdex/internal/module/peers"
	"github.com/wake/purdex/internal/team"
)

// Relay timeouts (plan v3 P6-4, branch A; the clock rule is §7 "P6-4b"). All of them end an op with a failure, which
// is irreversible, so none is judged inside the boot grace (BootGraceS), as the frame reconciliation is not.
//
//   - A member op still `requested` and never `seen` fails member_unresponsive RelayClaimTimeoutS (60 s) after it ENTERED
//     requested — its updated_at, which nothing else touches while it is requested and unseen. Not created_at: an op
//     approved after nine minutes (RQ-2) must not fail the moment it enters requested.
//   - After `seen` the mod is busy with a running turn and will claim when it ends. #2439: while the agent module says the
//     member is in a turn (running, or waiting on a prompt) the op waits up to RelayBusyCapS (60 min) after seen_at; at
//     RelayStallTimeoutS (15 min) the lead is told once; at the cap it fails member_busy_timeout (member_blocked when the
//     agent is waiting on a prompt). A member that is idle (its turn ended) and still unclaimed RelayIdleGraceS (2 min)
//     after it was first seen idle fails member_unresponsive: the mod did not claim. With no agent status at all, the old
//     rule stands: member_unresponsive RelayStallTimeoutS after seen_at.
//   - Never seen: member_unseen (member_blocked when the agent says it is waiting on a prompt), so the lead can tell a
//     mod that never answered from one that was busy.
//   - When it cannot be told whether the member has a status (tmux or the registry does not answer, a rename the agent
//     module has not heard of; #4704) nothing is judged, until RelayBusyCapS after the op entered requested or was seen.
//   - A stall: an op past claimed with no state change for RelayStallTimeoutS is looked at in the pane's frame first
//     (a /clear nobody reported, a member that is gone); if it is still not terminal it fails: member_unresponsive for a
//     member op, handoff_incomplete for a self op (coordinator decision 4).

// sweepRelayTimeouts is the sweeper's liveness-tick step.
func (m *Module) sweepRelayTimeouts() {
	now := m.now()
	if now < m.bootAt+team.BootGraceS*1000 {
		return
	}
	ops, err := m.store.ListActiveRelayOps()
	if err != nil {
		m.logf("[team] relay timeouts: list: %v", err)
		return
	}
	m.pruneBusyMarks(ops)
	var waiting []string
	for _, op := range ops {
		if op.Kind == team.RelayKindMember && op.State == team.RelayRequested {
			waiting = append(waiting, op.SessionID)
		}
	}
	statuses, cancel := m.memberStatusesOf(waiting)
	defer cancel()
	for _, op := range ops {
		if m.stopping() {
			return
		}
		m.judgeRelayTimeout(op, now, statuses)
	}
}

func (m *Module) judgeRelayTimeout(op team.RelayOp, now int64, statuses *memberStatuses) {
	claimMs, stallMs := int64(team.RelayClaimTimeoutS)*1000, int64(team.RelayStallTimeoutS)*1000
	switch {
	case op.Kind == team.RelayKindMember && op.State == team.RelayRequested:
		m.judgeMemberRequested(op, now, claimMs, stallMs, statuses)
	case op.State == team.RelayCleared:
		if now < op.UpdatedAt+stallMs {
			return
		}
		// The mod reports done when the SEED turn ends, and the seed sends the new session on with the original work, so
		// its first turn often runs past 15 minutes. If the new session is alive the relay itself succeeded: report done
		// (amends coordinator decision 4, 1f 2026-10-09). Only a new session that is not there fails the op.
		switch m.newSessionPresence(op) {
		case peersmod.PresenceLive:
			m.settleOnTimeout(op, RelayReport{State: team.RelayDone, At: now})
			return
		case peersmod.PresenceUnknown:
			// Neither done nor failed can be told apart: both end the op for good. Wait, but only up to twice the stall since the op
			// entered cleared (updated_at, the very field the stall is measured from; it survives a restart), so a registry file
			// that never becomes verifiable cannot hold the op, and with it the session's next relay, for ever (#1857).
			if now < op.UpdatedAt+2*stallMs {
				m.logPresenceUnknown("the stalled relay op "+op.ID, op.NewSessionID)
				return
			}
		}
		reason := team.RelayReasonHandoffIncomplete
		if op.Kind == team.RelayKindMember {
			reason = team.RelayReasonMemberUnresponsive
		}
		m.failOnTimeout(op, reason)
	case pastClaimed(op):
		if now < op.UpdatedAt+stallMs {
			return
		}
		cur, err := m.reconcileFromFrames(context.Background(), op) // the frame may say it cleared or died
		if err != nil {
			m.logf("[team] stall of op %s: %v", op.ID, err)
			return // unknown is not a verdict
		}
		if cur.State.Terminal() || cur.State != op.State {
			return // reconciled: the frame decided
		}
		reason := team.RelayReasonHandoffIncomplete
		if op.Kind == team.RelayKindMember {
			reason = team.RelayReasonMemberUnresponsive
		}
		m.failOnTimeout(op, reason)
	}
}

// judgeMemberRequested is the rule for a member op in requested (see the list at the top of the file).
func (m *Module) judgeMemberRequested(op team.RelayOp, now, claimMs, stallMs int64, statuses *memberStatuses) {
	mr, status, known, sure, err := m.memberAgentStatus(op, statuses)
	if err != nil {
		m.logf("[team] relay timeout of op %s skipped: %v", op.ID, err) // one unreadable sweep is no verdict on a failure that cannot be undone
		return
	}
	if !sure && (m.stopping() || now < max(op.UpdatedAt, op.SeenAt)+int64(team.RelayBusyCapS)*1000) {
		return // a status that cannot be told is no verdict, but it holds the op no longer than a member in its turn would
	}
	if op.SeenAt == 0 {
		if now >= op.UpdatedAt+claimMs {
			reason := team.RelayReasonMemberUnseen
			if known && status == agentWaiting {
				reason = team.RelayReasonMemberBlocked
			}
			m.failOnTimeout(op, reason)
		}
		return
	}
	switch {
	case !known:
		if now >= op.SeenAt+stallMs {
			m.failOnTimeout(op, team.RelayReasonMemberUnresponsive)
		}
	case status == agentRunning || status == agentWaiting:
		m.forgetIdle(op.ID)
		if now >= op.SeenAt+int64(team.RelayBusyCapS)*1000 {
			reason := team.RelayReasonMemberBusyTimeout
			if status == agentWaiting {
				reason = team.RelayReasonMemberBlocked
			}
			m.failOnTimeout(op, reason)
		} else if now >= op.SeenAt+stallMs {
			m.busyNoticeOnce(op, mr)
		}
	default: // idle (or error, clear): the turn ended and the mod has not claimed
		if since := m.idleSinceOf(op.ID, now); now >= since+int64(team.RelayIdleGraceS)*1000 {
			m.failOnTimeout(op, team.RelayReasonMemberUnresponsive)
		}
	}
}

// memberAgentStatus reads the member's agent status; known is false when there is no reading or the
// session is no active member of a live team (then the old rule applies). sure is false when it cannot be told whether there is one (memberStatuses.of). A store error is
// returned, not folded into "unknown": the caller must not judge on it. The agent module drops the reading of a cleared session, so a `clear` is
// "unknown" too.
func (m *Module) memberAgentStatus(op team.RelayOp, statuses *memberStatuses) (mr memberRow, status string, known, sure bool, err error) {
	if m.status == nil {
		return memberRow{}, "", false, true, nil
	}
	mr, _, ok, err := m.store.ActiveMemberInLiveTeam(op.SessionID)
	if err != nil {
		return memberRow{}, "", false, false, err
	}
	if !ok {
		return memberRow{}, "", false, true, nil
	}
	status, known, sure = statuses.of(mr)
	return mr, status, known, sure, nil
}

// idleSinceOf is when this daemon first saw the op's member idle (now on the first look). In memory: after a restart the
// count starts again, which only gives the mod another two minutes.
func (m *Module) idleSinceOf(opID string, now int64) int64 {
	m.busyMu.Lock()
	defer m.busyMu.Unlock()
	if m.idleSince == nil {
		m.idleSince = map[string]int64{}
	}
	if t, ok := m.idleSince[opID]; ok {
		return t
	}
	m.idleSince[opID] = now
	return now
}

func (m *Module) forgetIdle(opID string) {
	m.busyMu.Lock()
	delete(m.idleSince, opID)
	m.busyMu.Unlock()
}

// busyNoticeOnce tells the lead, once per op, that the member's turn is long and the relay waits for its end. A notice that
// did not go is tried again at the next sweep. Once per daemon run: the mark is in memory, so a restart inside the wait can
// repeat it once.
func (m *Module) busyNoticeOnce(op team.RelayOp, mr memberRow) {
	if m.sender == nil {
		return
	}
	m.busyMu.Lock()
	if m.busyNoticed == nil {
		m.busyNoticed = map[string]struct{}{}
	}
	if _, done := m.busyNoticed[op.ID]; done {
		m.busyMu.Unlock()
		return
	}
	m.busyNoticed[op.ID] = struct{}{}
	m.busyMu.Unlock()
	undo := func() {
		m.busyMu.Lock()
		delete(m.busyNoticed, op.ID)
		m.busyMu.Unlock()
	}
	if !m.goTracked(func() {
		t, ok, err := m.store.TeamByID(op.TeamID)
		if err != nil {
			m.logf("[team] busy notice of op %s: %v", op.ID, err)
			undo() // transient: the next sweep tries again
			return
		}
		if !ok || t.EndedAt != 0 {
			return // no live team to tell: the mark stays, there is nothing to retry
		}
		if m.status == nil {
			return
		}
		// This goroutine runs after the sweep judged: the member's turn may have ended, or it may have claimed, since.
		// A notice that would be false is dropped and its mark stays (it is not retried).
		statuses, cancel := m.memberStatusesOf([]string{mr.SessionID})
		defer cancel()
		status, known, sure := statuses.of(mr)
		if !sure {
			undo()
			return
		}
		if !known || (status != agentRunning && status != agentWaiting) {
			return
		}
		address, _ := m.memberNoticeName(mr)
		cur, ok, err := m.store.GetRelayOp(op.ID) // last: the reads above can take seconds
		if err != nil {
			m.logf("[team] busy notice of op %s: %v", op.ID, err)
			undo()
			return
		}
		if !ok || cur.State != team.RelayRequested {
			return
		}
		if !m.noticeToLead(mr, t, fmt.Sprintf(team.RelayBusyNoticeFmt, address, strings.TrimPrefix(mr.Ref, "_")), "busy notice") {
			undo()
		}
	}) {
		undo()
	}
}

// pruneBusyMarks drops the marks of ops that are no longer active.
func (m *Module) pruneBusyMarks(active []team.RelayOp) {
	live := make(map[string]struct{}, len(active))
	for _, op := range active {
		live[op.ID] = struct{}{}
	}
	m.busyMu.Lock()
	defer m.busyMu.Unlock()
	for id := range m.busyNoticed {
		if _, ok := live[id]; !ok {
			delete(m.busyNoticed, id)
		}
	}
	for id := range m.idleSince {
		if _, ok := live[id]; !ok {
			delete(m.idleSince, id)
		}
	}
}

// failOnTimeout fails op with reason through the same path as a report (CAS on the state, the updated_at and the
// seen_at of the snapshot; the follow-ups and the lead's notice on Applied only).
func (m *Module) failOnTimeout(op team.RelayOp, reason string) {
	m.settleOnTimeout(op, RelayReport{State: team.RelayFailed, Reason: reason, At: m.now()})
}

// newSessionPresence is the presence of a cleared op's new session: Live when a verified frame on the op's pane (or the registry)
// shows it, Gone when the registry was read and does not, Unknown when it could not be told (SessionPresence).
func (m *Module) newSessionPresence(op team.RelayOp) peersmod.Presence {
	return m.newSessionPresenceFrom(op, m.liveFramesOnce(context.Background()))
}

// liveFramesOnce reads the live cc frames at the first call and answers every later question from an index of that one read (a
// verified frame's pane + session), so a caller judging several ops scans the frames once, not once per op. A failed read is
// not retried: the registry then decides for all of them.
func (m *Module) liveFramesOnce(ctx context.Context) func(pane, sessionID string) bool {
	var (
		once sync.Once
		live map[[2]string]bool
	)
	return func(pane, sessionID string) bool {
		once.Do(func() {
			if m.frames == nil {
				return
			}
			if frames, err := m.frames.LiveSessions(ctx, "cc"); err == nil {
				live = make(map[[2]string]bool, len(frames))
				for _, f := range frames {
					if f.Verified {
						live[[2]string{f.PaneID, f.SessionID}] = true
					}
				}
			}
		})
		return live[[2]string{pane, sessionID}]
	}
}

// newSessionPresenceFrom is newSessionPresence over the frame index liveFrame answers from (asked only for an op with a pane).
func (m *Module) newSessionPresenceFrom(op team.RelayOp, liveFrame func(pane, sessionID string) bool) peersmod.Presence {
	if op.NewSessionID == "" {
		return peersmod.PresenceGone
	}
	if _, pane, _ := m.opBinding(op); pane != "" && liveFrame(pane, op.NewSessionID) {
		return peersmod.PresenceLive
	}
	return m.origins.SessionPresence(op.NewSessionID)
}

// settleOnTimeout applies rep (failed, or done for a stalled cleared) to op, conditional on the snapshot the judgement
// used: a seen, a claim or a report that landed since wins.
func (m *Module) settleOnTimeout(op team.RelayOp, rep RelayReport) {
	reason := rep.Reason
	rep.Expect = &RelayExpect{State: op.State, UpdatedAt: op.UpdatedAt, SeenAt: op.SeenAt}
	_, applied, err := m.applyReconcile(op, rep)
	switch {
	case err != nil:
		m.logf("[team] relay op %s timeout: %v", op.ID, err)
	case applied:
		m.logf("[team] relay op %s timed out → %s (%s)", op.ID, rep.State, reason)
	default:
		m.logf("[team] relay op %s: a timeout judged from a stale read was skipped (progress landed first)", op.ID)
	}
}
