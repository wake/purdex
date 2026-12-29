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
	// whatever the trigger, the context the idle half summarised is gone: its file is stale (RT-3a1 T31)
	if err := m.store.DeleteFreshHalf(req.SessionID, "", m.now()); err != nil {
		m.logf("[team] compacted %s: drop the fresh half: %v", req.SessionID, err)
	}
	m.rosterChanged()
	m.writeJSON(w, http.StatusOK, team.RelayCompactedResponse{})
}
