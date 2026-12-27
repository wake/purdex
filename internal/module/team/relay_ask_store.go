package teammod

import (
	"fmt"

	"github.com/wake/purdex/internal/team"
)

// relay_asks is what is left of a member's relay ask (spec 2026-10-10-member-relay-ask): the table, and the closing of whatever
// is still open. Nothing writes an ask any more; the lead's `pdx relay _<ref>` still marks an open one accepted (relay_member_store.go).

// relayAskSchema is the new table (CREATE IF NOT EXISTS: a new table needs no migration).
const relayAskSchema = `
	CREATE TABLE IF NOT EXISTS relay_asks (
		id          TEXT PRIMARY KEY,
		team_id     TEXT    NOT NULL,
		spawn_op    TEXT    NOT NULL,
		session_id  TEXT    NOT NULL,
		used_pct    INTEGER NOT NULL,
		window      INTEGER NOT NULL,
		state       TEXT    NOT NULL CHECK (state IN ('open','accepted','expired','withdrawn')),
		reason      TEXT    NOT NULL DEFAULT '',
		op_id       TEXT    NOT NULL DEFAULT '',
		notified_at INTEGER NOT NULL DEFAULT 0,
		created_at  INTEGER NOT NULL,
		expires_at  INTEGER NOT NULL,
		closed_at   INTEGER NOT NULL DEFAULT 0
	);
	CREATE UNIQUE INDEX IF NOT EXISTS relay_asks_one_open ON relay_asks (session_id) WHERE state = 'open';`

// closeAsksIn withdraws, in the caller's transaction, every open ask matching cond (with reason) and ends the relay_unanswered pause
// of each one that was unanswered, telling its session text. n is how many asks closed.
func closeAsksIn(tx dbtxq, cond string, args []any, reason string, now int64, text string) (int64, error) {
	rows, err := tx.Query(`SELECT session_id FROM relay_asks WHERE state = 'open' AND unanswered_at > 0 AND (`+cond+`)`, args...)
	if err != nil {
		return 0, err
	}
	var unanswered []string
	for rows.Next() {
		var sid string
		if err := rows.Scan(&sid); err != nil {
			rows.Close()
			return 0, err
		}
		unanswered = append(unanswered, sid)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()
	res, err := tx.Exec(`UPDATE relay_asks SET state = 'withdrawn', reason = ?, closed_at = ? WHERE state = 'open' AND (`+cond+`)`,
		append([]any{reason, now}, args...)...)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	for _, sid := range unanswered {
		if err := endUnansweredPauseIn(tx, sid, text, now); err != nil {
			return 0, err
		}
	}
	return n, nil
}

// CloseAllRelayAsks withdraws every open ask, whoever it belongs to (auto relay retired: nothing answers them any more). A member
// left paused by its unanswered ask is resumed with the "ended" text. n is how many asks closed.
func (s *Store) CloseAllRelayAsks(now int64) (int64, error) {
	return s.closeRelayAsks(`1 = 1`, nil, now)
}

// CloseRelayAskOf closes only sessionID's open asks, the same way (a person's release when the boot cleanup had failed).
func (s *Store) CloseRelayAskOf(sessionID string, now int64) (int64, error) {
	return s.closeRelayAsks(`session_id = ?`, []any{sessionID}, now)
}

func (s *Store) closeRelayAsks(cond string, args []any, now int64) (int64, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("close relay asks: %w", err)
	}
	defer tx.Rollback()
	n, err := closeAsksIn(tx, cond, args, team.RelayAskWithdrawRetired, now, team.PauseResumedUnansweredEnded)
	if err != nil {
		return 0, fmt.Errorf("close relay asks: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("close relay asks: %w", err)
	}
	return n, nil
}
