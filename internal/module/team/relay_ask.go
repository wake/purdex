package teammod

import (
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/wake/purdex/internal/team"
)

// POST /api/relay/ask is a fixed refusal: the member's own 70% ask is retired (spec 2026-12-27-auto-relay-retirement §2.2), and
// an older mod only reads the error code. The route and this answer go with `pdx relay ask` in a later phase.

// handleRelayAsk is POST /api/relay/ask. A member of this host (local, or remote to its lead) is told relay_unsupported, any
// other session (a lead included) not_member. Nothing is written, so it takes no createMu.
func (m *Module) handleRelayAsk(w http.ResponseWriter, r *http.Request) {
	if m.stopping() {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping", nil)
		return
	}
	var req team.RelayAskRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	if u, err := uuid.Parse(req.RequestID); err != nil || u.Version() != 4 || u.Variant() != uuid.RFC4122 {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "request_id must be a UUID v4", nil)
		return
	}
	if strings.TrimSpace(req.SessionID) == "" || req.UsedPct < 0 || req.UsedPct > 100 || req.Window < 0 {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "session_id is required; used_pct must be 0–100 and window non-negative", nil)
		return
	}
	if _, ok, err := m.store.ActiveRemoteMemberBySession(req.SessionID); err != nil {
		m.logf("[team] relay ask %s: %v", req.RequestID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	} else if ok {
		m.writeMemberAutoOff(w)
		return
	}
	_, _, isMember, err := m.store.ActiveMemberInLiveTeam(req.SessionID)
	if err != nil {
		m.logf("[team] relay ask %s: %v", req.RequestID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if isMember {
		m.writeMemberAutoOff(w)
		return
	}
	m.writeErr(w, http.StatusConflict, team.ErrNotMember, "the session is not an active member of a live team", nil)
}

// writeMemberAutoOff is the answer to an ask while relay.member_auto is off. relay_unsupported is the code the mod already
// treats as "do not ask again for another 10 points" (spec member-relay-switch §2-3).
func (m *Module) writeMemberAutoOff(w http.ResponseWriter) {
	m.writeErr(w, http.StatusConflict, team.ErrRelayUnsupported, "member 自動接力已在主機設定關閉 (member automatic relay is off in the host config)", nil)
}
