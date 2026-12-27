package teammod

import (
	"net/http"
	"strings"

	"github.com/wake/purdex/internal/team"
)

// A compaction report is taken in: the stale fresh half is dropped and nobody is told.

// handleRelayCompacted is POST /api/relay/compacted.
func (m *Module) handleRelayCompacted(w http.ResponseWriter, r *http.Request) {
	var req team.RelayCompactedRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.SessionID) == "" {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "session_id is required", nil)
		return
	}
	if req.Trigger != "auto" && req.Trigger != "manual" && req.Trigger != "idle" {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, `trigger must be "auto", "manual" or "idle"`, nil)
		return
	}
	if req.Intercepted {
		// the mod answered {skip}: nothing was compacted, so none of a compaction's bookkeeping runs (RT-4 T42)
		if req.Trigger == "manual" {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "a manual compaction is never intercepted", nil)
			return
		}
		m.writeJSON(w, http.StatusOK, team.RelayCompactedResponse{Noticed: false, Route: team.InterceptRouteSilent})
		return
	}
	// whatever the trigger, the context the idle half summarised is gone: its file is stale (RT-3a1 T31)
	if err := m.store.DeleteFreshHalf(req.SessionID, "", m.now()); err != nil {
		m.logf("[team] compacted %s: drop the fresh half: %v", req.SessionID, err)
	}
	m.rosterChanged()
	if req.Trigger == "manual" {
		m.writeJSON(w, http.StatusOK, team.RelayCompactedResponse{})
		return
	}
	mr, _, ok, err := m.store.ActiveMemberInLiveTeam(req.SessionID)
	if err != nil {
		m.logf("[team] compacted %s: %v", req.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if !ok {
		m.writeJSON(w, http.StatusOK, team.RelayCompactedResponse{})
		return
	}
	// The member compacted on its own, so an open ask is moot (member relay ask §3.3); the compaction notice below is the
	// only message, the withdrawal adds none. A withdrawal that fails fails the call, before anything is sent: the ask
	// would stay open and be notified again, so the mod retries (disarming and withdrawing are both idempotent).
	m.askMu.Lock() // behind an ask notice that is on the wire (see sendAskNotice)
	_, err = m.store.WithdrawRelayAsk(mr.SessionID, team.RelayAskWithdrawCompacted, m.now())
	m.askMu.Unlock()
	if err != nil {
		m.logf("[team] compacted %s: withdraw the relay ask: %v", req.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	m.askAnswered() // a member its unanswered final ask had paused is resumed by the withdrawal
	m.writeJSON(w, http.StatusOK, team.RelayCompactedResponse{})
}
