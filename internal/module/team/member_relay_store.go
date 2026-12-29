package teammod

import (
	"database/sql"
	"errors"
	"fmt"

	"github.com/wake/purdex/internal/team"
)

// What is left of the member_relay approval row's state machine (RQ-2a): the close that takes its op along (D9). Nothing
// opens such a row or approves one any more; the boot's retireAutoRelay closes the old ones through here.

// kindOf is the kind of approval id; found is false when there is no such row. A read failure is an error — the caller
// must not fall back to the generic close, which would close a member_relay row without its op.
func (s *Store) kindOf(id string) (kind team.Kind, found bool, err error) {
	var k string
	err = s.db.QueryRow(`SELECT kind FROM approval_requests WHERE id = ?`, id).Scan(&k)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("kind of approval %s: %w", id, err)
	}
	return team.Kind(k), true, nil
}

// lockApproval takes the write lock before any read (a no-op write), as closeSelfRelayApprovedIn does.
func lockApproval(tx *sql.Tx, id string) error {
	_, err := tx.Exec(`UPDATE approval_requests SET id = id WHERE id = ?`, id)
	return err
}

// opOfRowIn is the member op linked to the row (relay_ops.request_id); ok is false when none.
func opOfRowIn(tx *sql.Tx, rowID string) (team.RelayOp, bool, error) {
	op, err := scanRelayOp(tx.QueryRow(`SELECT `+relayCols+` FROM relay_ops WHERE request_id = ?`, rowID))
	if errors.Is(err, sql.ErrNoRows) {
		return team.RelayOp{}, false, nil
	}
	return op, err == nil, err
}

// moveOpWithRowIn moves the row's op the way the row's close implies (denied → cancelled{denied}, timeout →
// cancelled{timeout}, anything else → cancelled{abandoned}) inside the close's transaction. An op that is no longer
// awaiting (the invariant broken; the boot repairs it) is left as it is: the row's close must not fail for it.
// It returns the op's id when it moved, for the wake after the commit.
func (s *Store) moveOpWithRowIn(tx *sql.Tx, a team.Approval, at int64) (string, error) {
	op, ok, err := opOfRowIn(tx, a.ID)
	if err != nil || !ok || op.State != team.RelayAwaitingApproval {
		return "", err
	}
	if s.beforeMemberOpMove != nil {
		if err := s.beforeMemberOpMove(); err != nil {
			return "", err
		}
	}
	rep := opReportForClosedRow(a, at)
	if _, res, err := reportRelayIn(tx, op.ID, rep); err != nil || res != ReportApplied {
		if err == nil {
			err = fmt.Errorf("op %s did not take %s (%v)", op.ID, rep.State, res)
		}
		return "", err
	}
	return op.ID, nil
}

// closeRelayCard closes a retired relay card (every close of a member_relay row, and the click that would approve a self_relay
// one): the CAS and the op's move in one transaction. An approve is refused here: nobody approves such a card any more.
func (s *Store) closeRelayCard(id string, c Close, guard string, guardArg int64) (team.Approval, bool, error) {
	fail := func(err error) (team.Approval, bool, error) {
		return team.Approval{}, false, fmt.Errorf("close relay card %s: %w", id, err)
	}
	if c.State == team.StateApproved {
		return fail(errors.New("a relay card is not approved any more"))
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fail(err)
	}
	defer tx.Rollback()
	if err := lockApproval(tx, id); err != nil {
		return fail(err)
	}
	n, err := closeRowIn(tx, id, c, guard, guardArg)
	if err != nil {
		return fail(err)
	}
	a, _, err := getRowIn(tx, id)
	if err != nil {
		return fail(err)
	}
	opID := ""
	if n == 1 {
		if opID, err = s.moveOpWithRowIn(tx, a, c.DecidedAt); err != nil {
			return fail(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fail(err)
	}
	if opID != "" {
		s.notifyOp(opID)
	}
	return a, n == 1, nil
}
