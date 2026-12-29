package teammod

import (
	"errors"
	"net/http"

	"github.com/wake/purdex/internal/team"
)

// A person's own /relay (RT-1a): the begin the mod makes with a valid person token. The token is spent only after the transaction
// that writes the relay committed, so a refusal or a storage failure costs the person nothing. Everything here runs under createMu.

// personClose is the close of a request the person approved by a typed command: the person decides, the daemon spends nothing.
func (m *Module) personClose(at int64) Close {
	by := team.PersonClient()
	return Close{State: team.StateApproved, DecidedAt: at, DecidedBy: &by}
}

// beginPerson is the person's /relay when the session has no open request: the op and its row are written approved at once
// (no quota read or spent, the member check passes for a manual payload), announced closed only.
func (m *Module) beginPerson(w http.ResponseWriter, op team.RelayOp, row team.Approval, hash, token string) {
	after, claimed, err := m.store.CreateSelfRelayApproved(op, row, hash, m.personClose(row.CreatedAt))
	switch {
	case errors.Is(err, ErrMemberRelayIsLeads):
		m.writeErr(w, http.StatusConflict, team.ErrMemberRelayIsLeads, "member 的接力由 lead 安排", nil)
		return
	case errors.Is(err, ErrRelayOpOpen) && m.writeRelayOpen(w, op.SessionID):
		return
	case errors.Is(err, ErrReuseStale): // the half went stale after reusableHalf passed: the same answer, so the mod begins without it
		m.writeErr(w, http.StatusConflict, team.ErrReuseInvalid, "reuse_op is not this session's fresh half, or its file is gone", nil)
		return
	case err != nil:
		m.logf("[team] relay begin %s: %v", op.SessionID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	m.persons.spend(token)
	m.logf("[team] relay op %s claimed: self, origin=%s (%s), request %s approved by the person at begin", op.ID, op.Ref, op.SessionID, after.ID)
	m.announceClosed(after, nil)
	m.writeJSON(w, http.StatusCreated, team.RelayBeginResponse{Op: claimed, RequestID: after.ID})
}
