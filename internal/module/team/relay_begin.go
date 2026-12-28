package teammod

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/wake/purdex/internal/team"
)

// handleRelayBegin is POST /api/relay/begin (spec §8.1): only a person's own
// /relay (a person token) begins a self relay. Without one the answer is a 409
// of spec §14 — member_relay_is_leads, self_relay_paused, else self_relay_off
// — and nothing is written, whether or not a relay is in progress; a repeated
// request_id reads back the op it opened (replayOfBegin). A person's
// begin writes, under createMu, one claimed op and its approved self_relay row
// (beginPerson). Only self: a member relay is the lead's POST /api/team/relays.
func (m *Module) handleRelayBegin(w http.ResponseWriter, r *http.Request) {
	if m.stopping() {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping", nil)
		return
	}
	var req team.RelayBeginRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	if !req.Self {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "only self relays begin here; a member relay is POST /api/team/relays", nil)
		return
	}
	if strings.TrimSpace(req.SessionID) == "" || req.UsedPercentage < 0 || req.UsedPercentage > 100 || req.Window < 0 {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "session_id is required; used_percentage must be 0–100 and window non-negative", nil)
		return
	}
	if req.RequestID != "" {
		if u, err := uuid.Parse(req.RequestID); err != nil || u.Version() != 4 || u.Variant() != uuid.RFC4122 {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "request_id must be a UUID v4", nil)
			return
		}
		if m.replayOfBegin(w, req) {
			return
		}
	}
	origin, ok, err := m.origins.ResolveOriginBySession(req.SessionID)
	if err != nil {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "registry unavailable; retry", nil)
		return
	}
	if !ok {
		m.writeErr(w, http.StatusNotFound, team.ErrUnknownSession, "session_id is not a live Claude Code session on this host", nil)
		return
	}
	role, state, _, err := m.selfRelayState(req.SessionID)
	if err != nil {
		m.logf("[team] relay begin %s: %v", req.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "role or switches unreadable; see the daemon log", nil)
		return
	}
	if role == roleMember && req.Manual {
		// A person's /relay in a member's session (MR-1, U-M1): the member refusals are lifted. It is judged like a
		// session with no role: the ordinary switch, and the pause (which a member cannot lift) is ignored.
		if !m.manualMemberAllowed(w, req.SessionID) {
			return
		}
		sw, err := m.switches.RelaySwitches()
		if err != nil {
			m.logf("[team] relay begin %s: %v", req.SessionID, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "role or switches unreadable; see the daemon log", nil)
			return
		}
		role, state = roleNone, "on"
		if !sw.SelfSolo {
			state = "off"
		}
	}
	person := req.Manual && req.PersonToken != "" // a person's own /relay (RT-1a): the token is checked under createMu
	switch {
	case person:
		// the switches, /relay off and the pause do not apply to what the person typed
	case role == roleMember:
		m.writeErr(w, http.StatusConflict, team.ErrMemberRelayIsLeads, "member 的接力由 lead 安排", nil)
		return
	case state == "paused":
		m.writeErr(w, http.StatusConflict, team.ErrSelfRelayPaused, "this session paused self relay (/relay on lifts it)", nil)
		return
	default: // off, or no person: only a person's own /relay begins one
		m.writeErr(w, http.StatusConflict, team.ErrSelfRelayOff, "self relay is off on this host (host config relay)", nil)
		return
	}
	// model_id / effort are the daemon's to fill (spec U18 (b), M21): the
	// session's last statusline reading, kept by the agent module. The mod
	// sends neither; a session without a reading shows neither.
	sp := team.SelfRelayPayload{UsedPercentage: req.UsedPercentage, Window: req.Window, Manual: req.Manual, Person: person, ReuseOp: req.ReuseOp}
	if m.usage != nil {
		if u, ok := m.usage.ContextUsage(req.SessionID); ok {
			sp.ModelID, sp.Effort = u.ModelID, u.Effort
		}
	}

	m.createMu.Lock()
	defer m.createMu.Unlock()
	if m.stopping() {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping", nil)
		return
	}
	if m.replayOfBegin(w, req) { // the same request may have won the lock while this one waited
		return
	}
	if !m.validPerson(req.SessionID, team.PersonCmdRelay, req.PersonToken) { // spent only once its effect is committed
		m.writeErr(w, http.StatusConflict, team.ErrPersonTokenInvalid, "the person token is unknown, spent, expired or not for this session's /relay", nil)
		return
	}
	// At most one open self-relay per session (spec §8.7 (c)): the op is
	// the authority; the approval row follows it. An op still in
	// awaiting_approval whose row is no longer open (or never got written)
	// is re-derived from the row first — the op and the row are two
	// writes, and a crash or a failed second write between them must not
	// hold the session's begins at 409 until the next daemon boot.
	if open, found, err := m.store.OpenRelayOpBySession(req.SessionID); err != nil {
		m.logf("[team] relay begin %s: %v", req.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	} else if found {
		if cur, still, err := m.reconcileAwaitingOp(open); err != nil {
			m.logf("[team] relay begin %s: reconcile op %s: %v", req.SessionID, open.ID, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
			return
		} else if still {
			m.writeJSON(w, http.StatusConflict, team.APIError{Error: team.ErrRelayOpen, Detail: "this session already has a relay in progress", Op: &cur})
			return
		}
	}
	if m.afterOpenCheck != nil {
		m.afterOpenCheck(req.SessionID)
	}
	// U13 again, under createMu just before the op is created (P4-3 review
	// H2): a session that became a member since the check above opens nothing.
	if role, err := m.relayRole(req.SessionID); err != nil {
		m.logf("[team] relay begin %s: %v", req.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "role unreadable; see the daemon log", nil)
		return
	} else if role == roleMember && !m.manualMemberAllowed(w, req.SessionID) { // a person's relay passes (MR-1) unless the member is being removed
		return
	}
	if err := os.MkdirAll(m.relayDir, 0o700); err != nil {
		m.logf("[team] relay begin %s: mkdir %s: %v", req.SessionID, m.relayDir, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "cannot create the relay directory; see the daemon log", nil)
		return
	}
	now := m.now()
	opID, reqID := m.newID(), req.RequestID
	if reqID == "" {
		reqID = m.newID()
	}
	handoffPath := filepath.Join(m.relayDir, opID+".md")
	if req.ReuseOp != "" { // the new op's file is the fresh half's (RT-3a1 T31); anything else is refused before a thing is written
		path, ok, err := m.reusableHalf(req.SessionID, req.ReuseOp)
		if err != nil {
			m.logf("[team] relay begin %s: reuse %s: %v", req.SessionID, req.ReuseOp, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
			return
		}
		if !ok {
			m.writeErr(w, http.StatusConflict, team.ErrReuseInvalid, "reuse_op is not this session's fresh half, or its file is gone", nil)
			return
		}
		handoffPath = path
	}
	pct := req.UsedPercentage
	op := team.RelayOp{
		ID: opID, Kind: team.RelayKindSelf, HostID: m.hostID(), SessionID: origin.SessionID, Ref: origin.Ref,
		RequestID: reqID, State: team.RelayAwaitingApproval, HandoffPath: handoffPath,
		UsedPercentage: &pct, CreatedAt: now, UpdatedAt: now, PID: origin.PID, PaneID: paneOf(origin.Tmux), ProcStart: origin.ProcStart,
	}
	sp.OpID = opID
	payload, err := json.Marshal(sp)
	if err != nil {
		m.writeErr(w, http.StatusInternalServerError, errStorage, "encode payload: "+err.Error(), nil)
		return
	}
	deadlineS := int64(team.SelfRelayDeadlineS)
	row := team.Approval{
		ID: reqID, Kind: team.KindSelfRelay, HostID: m.hostID(), Origin: origin, Payload: payload, State: team.StateOpen,
		CreatedAt: now, DeadlineAt: now + deadlineS*1000, LeaseUntil: now + team.LeaseS*1000,
	}
	hash := requestHash(team.KindSelfRelay, origin.SessionID, int(deadlineS), payload)
	m.beginPerson(w, op, row, hash, req.PersonToken)
}

// replayOfBegin answers a begin whose request_id already opened an op (the CLI's retry after a lost response, PR #1726 A-1) with that
// op, in whatever state it is now, never a second one; true when it answered (a replay or an error). It runs before createMu and again
// under it: two identical begins that arrive together must both get the op the first one opened (codex, UP-3b).
func (m *Module) replayOfBegin(w http.ResponseWriter, req team.RelayBeginRequest) bool {
	if req.RequestID == "" {
		return false
	}
	op, ok, err := m.store.RelayOpByRequest(req.RequestID)
	if err != nil {
		m.logf("[team] relay begin %s: replay lookup %s: %v", req.SessionID, req.RequestID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return true
	}
	if !ok {
		return false
	}
	// Same id ⇒ same request: the session AND the payload must match (Store.Create's idempotency rule, "same hash is a retry, a
	// different hash is a conflicting reuse"); anything else is 409.
	if op.SessionID != req.SessionID {
		m.writeErr(w, http.StatusConflict, team.ErrBadRequest, "request_id belongs to another session's relay", nil)
		return true
	}
	if !sameBeginPayload(m, op, req) {
		m.writeErr(w, http.StatusConflict, team.ErrBadRequest, "request_id reused with a different used_percentage, window or manual", nil)
		return true
	}
	m.writeJSON(w, http.StatusCreated, team.RelayBeginResponse{Op: op, RequestID: op.RequestID})
	return true
}

// writeRelayOpen answers 409 relay_open with the session's open op; false
// (nothing written) when there is none to show.
func (m *Module) writeRelayOpen(w http.ResponseWriter, sessionID string) bool {
	open, found, err := m.store.OpenRelayOpBySession(sessionID)
	if err != nil || !found {
		return false
	}
	m.writeJSON(w, http.StatusConflict, team.APIError{Error: team.ErrRelayOpen, Detail: "this session already has a relay in progress", Op: &open})
	return true
}

// manualMemberAllowed is false (and the answer written) when a member's manual begin cannot go on: the member is
// being removed, or the role cannot be read. A member of a team led on another host passes like a local one (MR-2).
func (m *Module) manualMemberAllowed(w http.ResponseWriter, sessionID string) bool {
	if killing, err := m.store.IsKillingMember(sessionID); err != nil {
		m.logf("[team] relay begin %s: %v", sessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "role unreadable; see the daemon log", nil)
		return false
	} else if killing {
		// moveTeamRoles moves active rows only: a relay now would leave the seat behind.
		m.writeErr(w, http.StatusConflict, team.ErrRelayUnsupported, "this member is being removed; it cannot be relayed by hand", nil)
		return false
	}
	return true
}

// sameBeginPayload reports whether a replayed begin carries the payload the
// op was opened with: the op's used_percentage and the approval row's
// window and manual flag (SelfRelayPayload). A row that cannot be read or
// decoded is "not the same" — a replay is proven, never assumed.
func sameBeginPayload(m *Module, op team.RelayOp, req team.RelayBeginRequest) bool {
	if op.UsedPercentage == nil || *op.UsedPercentage != req.UsedPercentage {
		return false
	}
	row, ok, err := m.store.Get(op.RequestID)
	if err != nil || !ok {
		return false
	}
	var sp team.SelfRelayPayload
	if err := json.Unmarshal(row.Payload, &sp); err != nil {
		return false
	}
	return sp.Window == req.Window && sp.Manual == req.Manual &&
		sp.Person == (req.Manual && req.PersonToken != "") && sp.ReuseOp == req.ReuseOp
}

// paneOf is the "%N" pane id at the end of an Origin.Tmux ("<session>:@<win>.%<pane>"), "" when there is none.
func paneOf(tmux string) string {
	if i := strings.LastIndex(tmux, ".%"); i >= 0 {
		return tmux[i+1:]
	}
	return ""
}
