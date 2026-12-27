package teammod

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/wake/purdex/internal/team"
)

// approve is THE approve of an open row (U23 D-U23-1: a click's and the
// daemon's own run the same statements): the kind's store CAS through
// closeWith, so the winner alone announces. A lead row's team is created
// in the same transaction with c.Grant, nil → the payload's (leadGrantOf);
// a self_relay row whose session became a member closes cancelled with its
// op instead (memberCancelled, U13). c must be an approval; hook kinds
// decide through decideHook and are refused here.
func (m *Module) approve(a team.Approval, c Close) (after team.Approval, won, memberCancelled bool, err error) {
	if c.State != team.StateApproved || team.IsHookKind(a.Kind) {
		return team.Approval{}, false, false, fmt.Errorf("approve %s: a %s row is not approved here (close %s)", a.ID, a.Kind, c.State)
	}
	switch a.Kind {
	case team.KindLead:
		if c.Grant == nil {
			g, err := leadGrantOf(a)
			if err != nil {
				return team.Approval{}, false, false, err
			}
			c.Grant = &g
		}
		after, won, err = m.approveLead(a, c)
	case team.KindAdopt:
		after, won, err = m.approveAdopt(a, c)
	case team.KindSelfRelay:
		after, won, err = m.closeWith(a.ID, func() (row team.Approval, won bool, err error) {
			row, won, memberCancelled, err = m.store.CloseSelfRelayApproved(a.ID, c, a.Origin.SessionID)
			if err == nil && won && c.SpentOut != nil && *c.SpentOut {
				m.markSpent(a.ID) // before closeWith announces the close
			}
			return row, won, err
		})
	case team.KindMemberRelay:
		// member_relay is retired: nothing can approve it, so the click cancels the card (its op follows, D9).
		after, won, err = m.closeAs(a.ID, Close{State: team.StateCancelled, DecidedAt: c.DecidedAt, DecidedBy: c.DecidedBy})
		if err == nil && won {
			err = &adoptRefusedError{Code: team.ErrUnsupportedKind}
		}
	default:
		after, won, err = m.closeAs(a.ID, c)
	}
	return after, won, memberCancelled, err
}

// leadGrantOf is a lead row's grant as requested: its payload's values.
func leadGrantOf(a team.Approval) (team.Grant, error) {
	var p team.LeadPayload
	if err := json.Unmarshal(a.Payload, &p); err != nil {
		return team.Grant{}, fmt.Errorf("lead row %s: decode payload: %w", a.ID, err)
	}
	name, label := p.TeamName, p.TeamLabel // copies: the grant owns its pointers
	return team.Grant{MaxMembers: p.MaxMembers, Roots: p.Roots, RootsCanonical: p.RootsCanonical, TeamName: &name, TeamLabel: &label}, nil
}

// leadTeamOf is the team a lead row's approval creates (spec §7.1); its id
// is the request's id (plan v3 deviation 1). The team's current name starts
// as the grant's approved one (D-N5); a grant without a name (nil: a
// caller that never went through leadGrantOf) is an unnamed team.
func leadTeamOf(a team.Approval, g team.Grant, at int64) team.Team {
	name := ""
	if g.TeamName != nil {
		name = *g.TeamName
	}
	// The label is the explicit one the grant carries, else the one derived from
	// the approved name (team-label D-L3, D-L5); never cut from the middle.
	label := ""
	if g.TeamLabel != nil {
		label = *g.TeamLabel
	}
	if label == "" {
		label = team.DeriveTeamLabel(name)
	}
	return team.Team{ID: a.ID, HostID: a.HostID, LeadSessionID: a.Origin.SessionID, LeadRef: a.Origin.Ref,
		TeamName: name, TeamLabel: label, Grant: g, RequestID: a.ID, CreatedAt: at}
}

// teamNote is the decision log line's suffix for an approval that created
// a team ("" for none).
func teamNote(a team.Approval) string {
	if a.Kind != team.KindLead || a.State != team.StateApproved || a.Grant == nil {
		return ""
	}
	name := ""
	if a.Grant.TeamName != nil && *a.Grant.TeamName != "" {
		name = fmt.Sprintf(" %q", *a.Grant.TeamName)
	}
	return fmt.Sprintf("; team %s%s created (max_members %d, roots %v)", a.ID, name, a.Grant.MaxMembers, a.Grant.Roots)
}

// afterApproved runs once for every close that won as approved, on every
// path — a click, create-time, the switch-on sweep, the tick, boot
// (announceClosed: the plan's one winner point). Later side effects of an
// approval (PL-1c's adopt notice) hang here, never on a route. Today it
// announces the roster: a lead approve creates a team inside the approve
// (closeLeadApprovedIn), and the other kinds leave the roster as it was,
// which rosterChanged's hash gate makes free.
func (m *Module) afterApproved(a team.Approval) {
	m.rosterChanged()
	if a.Kind == team.KindSelfRelay && m.takeSpent(a.ID) {
		m.announceSpend(a.Origin.SessionID) // the approval's own transaction spent a unit: announce the chain's new numbers
	}
	if a.Kind == team.KindAdopt {
		m.kickNotices() // the adopted member is owed its notice
		if m.noticeKick != nil {
			m.noticeKick() // test seam: counts the kicks
		}
	}
}

// unattendedOn reads the U23 switch. Every caller holds createMu, so a
// create that reads it off committed before a switch-on's sweep, which
// then approves it. A read error is off (fail closed), logged once per
// distinct error.
func (m *Module) unattendedOn() bool {
	st, err := m.unattended.Unattended()
	if err != nil {
		if err.Error() != m.unattendedErr {
			m.unattendedErr = err.Error()
			m.logf("[team] unattended switch unreadable, treated as off: %v", err)
		}
		return false
	}
	m.unattendedErr = ""
	return st.On
}

// daemonClose is the Close of an approval the daemon makes itself (U23):
// decided by {kind unattended, label 無人值守模式}, no addr. Only tests use it now; 7-2b deletes it together with Close.Auto.
func daemonClose(at int64, g *team.Grant) Close {
	by := team.UnattendedClient()
	return Close{State: team.StateApproved, DecidedAt: at, DecidedBy: &by, Grant: g, Auto: true}
}

// createApprovedLead is handleCreate's write while the switch is on (PU-1b2
// rule 1): the row is inserted and approved in one transaction (its first
// committed state is approved, so no snapshot or poll sees it open), then
// announced as closed only. A refusal of the approve's re-checks is the
// create's own 409 with nothing written. Caller holds createMu.
func (m *Module) createApprovedLead(w http.ResponseWriter, row team.Approval, hash string, c Close, g *team.Grant, token string) {
	var err error
	var after team.Approval
	c.Grant = g
	t := leadTeamOf(row, *g, row.CreatedAt)
	// A named lead is renamed first, under the approval's lock like a decide's, and gets the name back when the write fails.
	var oldName string
	renamed := false
	unlock := func() {}
	if g.LeadName != "" {
		unlock = m.approvalLocks.lock(row.ID)
		if oldName, err = m.renameForLead(row.Origin.SessionID, g.LeadName); err != nil {
			unlock()
			if !m.writeLeadNameErr(w, row, err) {
				m.logf("[team] create %s: %v", row.ID, err)
				m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
			}
			return
		}
		renamed = true
	}
	after, err = m.store.CreateApproved(row, hash, func(tx *sql.Tx) error {
		_, err := closeLeadApprovedIn(tx, row.ID, c, t)
		return err
	})
	if renamed && err != nil {
		m.undoLeadRename(row.Origin.SessionID, oldName)
	}
	unlock()
	switch {
	case errors.Is(err, ErrLeadHasTeam):
		m.writeErr(w, http.StatusConflict, team.ErrAlreadyLead, "this session already leads a live team", nil)
	case errors.Is(err, ErrMemberCannotLead):
		m.writeErr(w, http.StatusConflict, team.ErrMemberCannotLead, "this session is a member of a live team; a member cannot lead", nil)
	case err != nil:
		m.logf("[team] create %s: %v", row.ID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
	default:
		m.logf("[team] approval %s approved by %s at create: kind=%s origin=%s (%s)%s", after.ID, c.DecidedBy.Kind, after.Kind, after.Origin.Ref, after.Origin.SessionID, teamNote(after))
		m.persons.spend(token)
		m.announceClosed(after, nil)
		if after.Kind == team.KindLead {
			m.afterLeadApproved(after.ID, after.Origin.SessionID, oldName, g.LeadName, renamed)
		}
		m.writeJSON(w, http.StatusCreated, after)
	}
}

// sweepTick is sweepUnattended's why for the tick's reconciliation, whose
// summary line is logged only when it refused something.
const sweepTick = "tick"

// sweepUnattended refuses every open agent request of the refusable kinds (lead, adopt, an agent's spawn card), oldest first:
// at switch-on (PU-1c), every tick while the switch is on (reconcileUnattended) and at boot. It approves nothing: the daemon no
// longer approves a self or member relay (the auto relay is retired), and the hook kinds are left open. Caller holds createMu and
// has read the switch on.
func (m *Module) sweepUnattended(why string) (refused int) {
	open, err := m.store.ListOpen()
	if err != nil {
		m.logf("[team] unattended sweep (%s): %v", why, err)
		return 0
	}
	for _, a := range open {
		if (team.UnattendedRefusable(a.Kind) && !personLeadCard(a)) || agentSpawnCard(a) {
			// An agent's lead or adopt request is not approved while unattended (RT-1b): it is refused, with the reason the
			// requester's CLI turns into the text. A person's typed command never reaches here: it is approved at its create.
			if _, won, err := m.closeAs(a.ID, Close{State: team.StateCancelled, DecidedAt: m.now(), Reason: team.ErrUnattendedRefused}); err != nil {
				m.logf("[team] unattended sweep (%s): refuse %s: %v", why, a.ID, err)
			} else if won {
				refused++
			}
		}
	}
	if why != sweepTick || refused > 0 {
		m.logf("[team] unattended sweep (%s): refused %d", why, refused)
	}
	return refused
}

// reconcileUnattended is the sweeper's half of decision 5 (rule 6): while the switch is on, every tick refuses the agent
// requests still open, so one that the switch-on sweep missed (a transient storage error, a lost race) does not stay open. open is
// the tick's own list, read before its closes: it only says whether a sweep is worth createMu; the sweep re-reads what is still
// open. The switch is read under createMu, as every caller of unattendedOn does.
func (m *Module) reconcileUnattended(open []team.Approval) {
	if !slices.ContainsFunc(open, unattendedRefusableRow) {
		return
	}
	m.createMu.Lock()
	defer m.createMu.Unlock()
	if !m.stopping() && m.unattendedOn() {
		m.sweepUnattended(sweepTick)
	}
}

// personLeadCard is an open lead request of a person's own /team --card: the switch-on sweep leaves it for the person to decide.
func personLeadCard(a team.Approval) bool {
	if a.Kind != team.KindLead {
		return false
	}
	var p team.LeadPayload
	return json.Unmarshal(a.Payload, &p) == nil && p.Person
}

// unattendedRefusableRow is an open request the switch-on sweep may refuse: a lead or adopt request, or an agent's spawn card.
func unattendedRefusableRow(a team.Approval) bool {
	return team.UnattendedRefusable(a.Kind) || agentSpawnCard(a)
}

// agentSpawnCard is an open spawn_resources card of an agent's spawn: the switch-on sweep refuses it like a lead or adopt request
// (RT-5a). A card of the person's own /team spawn is left for the person.
func agentSpawnCard(a team.Approval) bool {
	if a.Kind != team.KindSpawnResources {
		return false
	}
	var p team.SpawnResourcesPayload
	return json.Unmarshal(a.Payload, &p) != nil || !p.Person
}
