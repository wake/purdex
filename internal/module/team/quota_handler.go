package teammod

import (
	"github.com/wake/purdex/internal/team"
)

// fillQuotas fills v.Quotas: every live session of the host with its chain root, leads flagged. The numbers stay 0: the
// shape is kept for the clients that read it (phase 7). Best-effort: ANY
// failure (registry, store, a looping chain) is logged and leaves it nil — null on the wire, never a partial or
// empty list that a client would take for the truth; the page above stays valid.
func (m *Module) fillQuotas(v *team.UnattendedView) {
	origins, err := m.origins.ListLiveOrigins()
	if err != nil {
		m.logf("[team] unattended quotas: %v", err)
		return
	}
	sids := make([]string, len(origins))
	for i, o := range origins {
		sids[i] = o.SessionID
	}
	roots, err := m.store.RootsOf(sids)
	if err != nil { // any read failure, a looping chain included: null, never a partial list that reads as authoritative
		m.logf("[team] unattended quotas: %v", err)
		return
	}
	out := make([]team.SessionQuota, 0, len(origins))
	for _, o := range origins {
		root, ok := roots[o.SessionID]
		if !ok {
			continue // its chain could not be read (logged above)
		}
		_, isLead, _ := m.store.LiveTeamByLead(o.SessionID)
		out = append(out, team.SessionQuota{SessionID: o.SessionID, RootSessionID: root, Title: o.Title, Address: o.Address, IsLead: isLead})
	}
	v.Quotas = out
}
