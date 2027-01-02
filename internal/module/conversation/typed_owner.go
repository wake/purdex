package conversation

import (
	"net/http"
	"slices"

	"github.com/wake/purdex/internal/module/agent"
)

// resolveClaudeOwner picks the Claude Code frame the request goes to; it answers the refusal itself when there is none.
// named (the caller's expected_session_id) takes that conversation's owner, however new the others are; without it the most
// recently seen agent of the tmux session owns it.
func (m *Module) resolveClaudeOwner(w http.ResponseWriter, r *http.Request, td *typedDeps, code, named string) (agent.PaneOwner, bool) {
	var owner agent.PaneOwner
	owners, err := td.owners.SessionOwners(r.Context(), code)
	if err != nil {
		fail(w, http.StatusServiceUnavailable, "owner_lookup_failed")
		return owner, false
	}
	if named != "" {
		i := slices.IndexFunc(owners, func(o agent.PaneOwner) bool { return o.SessionID == named && o.AgentType == "cc" })
		if i < 0 {
			refuse(w, http.StatusConflict, "owner_changed")
			return owner, false
		}
		owner = owners[i]
	} else if len(owners) > 0 {
		owner = owners[0]
	}
	if owner.AgentType != "cc" || owner.SessionID == "" || owner.TmuxPaneID == "" {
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
