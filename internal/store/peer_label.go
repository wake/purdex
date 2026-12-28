// internal/store/peer_label.go
package store

import (
	"database/sql"
	"time"
)

// PeerLabel is one peer_labels row. Label is "" when the row was released.
type PeerLabel struct {
	SessionID string
	Label     string
	Rev       int64
	SetAt     time.Time
}

// PeerLabelStore persists Peer Address v2 labels on the shared meta DB.
type PeerLabelStore struct{ db *sql.DB }

// PeerLabels returns the label store backed by this MetaStore's DB.
func (m *MetaStore) PeerLabels() *PeerLabelStore { return &PeerLabelStore{db: m.db} }

// Snapshot returns every row, released ones included (Label "").
func (s *PeerLabelStore) Snapshot() ([]PeerLabel, error) {
	rows, err := s.db.Query(`SELECT session_id, label, rev, set_at FROM peer_labels ORDER BY session_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]PeerLabel, 0)
	for rows.Next() {
		var (
			p     PeerLabel
			label sql.NullString
			setAt int64
		)
		if err := rows.Scan(&p.SessionID, &label, &p.Rev, &setAt); err != nil {
			return nil, err
		}
		p.Label = label.String
		p.SetAt = time.UnixMilli(setAt)
		out = append(out, p)
	}
	return out, rows.Err()
}

// nextRev bumps peer_label_seq inside tx and returns the new value.
func nextRev(tx *sql.Tx) (int64, error) {
	var rev int64
	err := tx.QueryRow(`UPDATE peer_label_seq SET rev = rev + 1 WHERE id = 1 RETURNING rev`).Scan(&rev)
	return rev, err
}

// Claim gives label to sessionID: bumps the revision and upserts, in one
// transaction. It touches no other session's row.
//
// It used to evict any other row holding label first, on the grounds that
// the caller had proven that holder was not live. Peer Address v3 D5/D7
// removed both halves of that: a label is a display name that nothing
// routes on, so two sessions may hold one, and the caller no longer proves
// anything about the holder. Evicting would silently un-name a live
// conversation to satisfy a uniqueness requirement that no longer exists.
func (s *PeerLabelStore) Claim(sessionID, label string, now time.Time) (PeerLabel, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return PeerLabel{}, err
	}
	defer tx.Rollback()
	rev, err := nextRev(tx)
	if err != nil {
		return PeerLabel{}, err
	}
	if _, err := tx.Exec(`
		INSERT INTO peer_labels (session_id, label, rev, set_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET label = excluded.label, rev = excluded.rev, set_at = excluded.set_at
	`, sessionID, label, rev, now.UnixMilli()); err != nil {
		return PeerLabel{}, err
	}
	if err := tx.Commit(); err != nil {
		return PeerLabel{}, err
	}
	return PeerLabel{SessionID: sessionID, Label: label, Rev: rev, SetAt: now}, nil
}

// ClaimIfAbsent is Claim for a session that has no peer_labels row yet (a released
// name still has its row, so it is not "absent"). ok is false and nothing changes,
// the revision included, when a row exists.
func (s *PeerLabelStore) ClaimIfAbsent(sessionID, label string, now time.Time) (PeerLabel, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return PeerLabel{}, false, err
	}
	defer tx.Rollback()
	rev, err := nextRev(tx) // first, like Claim: takes the write lock at once; the rollback below undoes it
	if err != nil {
		return PeerLabel{}, false, err
	}
	res, err := tx.Exec(`
		INSERT INTO peer_labels (session_id, label, rev, set_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(session_id) DO NOTHING
	`, sessionID, label, rev, now.UnixMilli())
	if err != nil {
		return PeerLabel{}, false, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return PeerLabel{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return PeerLabel{}, false, err
	}
	return PeerLabel{SessionID: sessionID, Label: label, Rev: rev, SetAt: now}, true, nil
}

// Release clears sessionID's label (row kept, rev bumped). ok is false
// when no row existed; nothing is written then.
//
// The transaction's FIRST statement is the no-op-or-not write below
// (UPDATE ... SET label = NULL WHERE session_id = ?), not a read: SQLite
// takes the write lock the instant that statement runs, rather than only
// after a preceding SELECT decides one is needed. A read-then-write here
// would open a window between the SELECT and the UPDATE in which another
// transaction could begin its own write and force this one to abort with
// BUSY_SNAPSHOT once it finally tries to upgrade to a write lock — leading
// with the write closes that window entirely. RowsAffected reports
// whether a row actually existed, so the "no row" case still short-
// circuits (via rollback) without a second round-trip.
func (s *PeerLabelStore) Release(sessionID string, now time.Time) (PeerLabel, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return PeerLabel{}, false, err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE peer_labels SET label = NULL WHERE session_id = ?`, sessionID)
	if err != nil {
		return PeerLabel{}, false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return PeerLabel{}, false, err
	}
	if n == 0 {
		// No row for this session: the rollback above discards this
		// statement's no-op write; nothing changes.
		return PeerLabel{}, false, nil
	}
	rev, err := nextRev(tx)
	if err != nil {
		return PeerLabel{}, false, err
	}
	if _, err := tx.Exec(`UPDATE peer_labels SET rev = ?, set_at = ? WHERE session_id = ?`, rev, now.UnixMilli(), sessionID); err != nil {
		return PeerLabel{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return PeerLabel{}, false, err
	}
	return PeerLabel{SessionID: sessionID, Label: "", Rev: rev, SetAt: now}, true, nil
}
