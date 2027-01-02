package conversation

import (
	"net/http"

	"github.com/wake/purdex/internal/module/agent"
)

// resolveClaudeOwner finds the Claude Code frame that owns the tmux session; it answers the refusal itself when there is none.
func (m *Module) resolveClaudeOwner(w http.ResponseWriter, r *http.Request, td *typedDeps, code string) (agent.PaneOwner, bool) {
	owners, err := td.owners.SessionOwners(r.Context(), code)
	var owner agent.PaneOwner
	found := len(owners) > 0
	if found {
		owner = owners[0]
	}
	switch {
	case err != nil:
		fail(w, http.StatusServiceUnavailable, "owner_lookup_failed")
		return owner, false
	case !found || owner.AgentType != "cc" || owner.SessionID == "" || owner.TmuxPaneID == "":
		refuse(w, http.StatusConflict, "not_claude")
		return owner, false
	}
	return owner, true
}

// paneIsUnique is the pane-identity check. The Enter must go to the pane whose Claude Code process runs the mod that did the
// fill, but the mod's owner stream carries no frame id or pid to compare (modevents.StreamInfo has only the stream, sid and
// cwd), so the check is: exactly one live Claude Code pane has this session id, and it is the resolved owner's (409
// ambiguous_pane / pane_mismatch otherwise). Used in both modes.
func (m *Module) paneIsUnique(w http.ResponseWriter, r *http.Request, td *typedDeps, owner agent.PaneOwner) bool {
	panes, err := td.panes.ConfirmedOwners(r.Context(), owner.SessionID)
	switch {
	case err != nil && len(panes) == 0:
		fail(w, http.StatusServiceUnavailable, "owner_lookup_failed")
		return false
	case len(panes) > 1:
		refuse(w, http.StatusConflict, "ambiguous_pane")
		return false
	case len(panes) == 0 || panes[0].TmuxPaneID != owner.TmuxPaneID:
		refuse(w, http.StatusConflict, "pane_mismatch")
		return false
	}
	return true
}
