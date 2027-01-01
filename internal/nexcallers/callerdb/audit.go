package callerdb

import (
	"context"
	"math"
	"time"
)

// How many refused requests of a caller are kept a minute, and a (UTC) day. The rest are only counted, so that a client that keeps
// asking does not fill the disk.
const (
	keptPerMinute = 60
	keptPerDay    = 1000
)

const auditSchema = `
	CREATE TABLE IF NOT EXISTS audit (
		id INTEGER PRIMARY KEY,
		at INTEGER NOT NULL,
		caller_id TEXT NOT NULL,
		caller_name TEXT NOT NULL,
		action TEXT NOT NULL,
		execution_id TEXT NOT NULL,
		status INTEGER NOT NULL,
		code TEXT NOT NULL,
		turn INTEGER NOT NULL,
		refused INTEGER NOT NULL DEFAULT 0,
		dropped INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS audit_caller_at ON audit (caller_id, at);
	CREATE INDEX IF NOT EXISTS audit_at ON audit (at);`

// Entry is one thing a caller did, or that was done about it (caller token spec §10): never what was in it. Action and Code are the
// daemon's own words. Status 0 is one without an outcome yet; Turn is one that counts against the turns an hour.
type Entry struct {
	CallerID, CallerName, Action, ExecutionID, Code string
	Status                                          int
	Turn                                            bool
	At                                              time.Time // when it happened; now if it is zero
}

func (s *Store) at(e Entry) time.Time {
	if e.At.IsZero() {
		return s.now()
	}
	return e.At
}

// What the column refused holds: which entries share a limit.
const (
	everyOne = iota // kept without one
	refused
	done
)

const insertAudit = `INSERT INTO audit (at, caller_id, caller_name, action, execution_id, status, code, turn, refused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`

func (e Entry) values(at time.Time, kind int) []any {
	return []any{at.UnixMilli(), e.CallerID, e.CallerName, e.Action, e.ExecutionID, e.Status, e.Code, e.Turn, kind}
}

// Begin writes down what is about to be done. What cannot be written down is not to be done: the turns an hour are counted here.
func (s *Store) Begin(e Entry) (int64, error) {
	e.Status, e.Code = 0, ""
	res, err := s.db.Exec(insertAudit, e.values(s.at(e), everyOne)...)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// Finish adds the outcome to what Begin wrote.
func (s *Store) Finish(id int64, executionID string, status int, code string) error {
	_, err := s.db.Exec(`UPDATE audit SET execution_id = ?, status = ?, code = ? WHERE id = ?`, executionID, status, code, id)
	return err
}

// Record writes down what has been done.
func (s *Store) Record(e Entry) error {
	_, err := s.db.Exec(insertAudit, e.values(s.at(e), everyOne)...)
	return err
}

// limited is whose entries share a limit.
type limited struct {
	callerID string
	kind     int
}

// heldEntries is the entries that are past a limit and not in the database yet.
type heldEntries struct {
	from, until time.Time // while the limit holds
	last        int64     // the row to count them on
	n           int
}

// Refused writes down a request that was turned away, as long as it is within the limits.
func (s *Store) Refused(e Entry) error { return s.keep(e, refused) }

// Done writes down what a caller has done that it can do as often as it likes. It has the limits of Refused, and counts apart: no
// number of refusals hides what was done.
func (s *Store) Done(e Entry) error { return s.keep(e, done) }

// keep writes an entry down. Past either limit the last one kept counts the rest, all at once with the next one that is kept: a
// caller that keeps asking is not to keep the database from a revocation.
func (s *Store) keep(e Entry, kind int) error {
	s.heldMu.Lock()
	defer s.heldMu.Unlock()
	whose := limited{e.CallerID, kind}
	now, h := s.at(e), s.held[whose]
	if h != nil {
		if !now.Before(h.from) && now.Before(h.until) {
			h.n++
			return nil
		}
		if err := s.writeHeld(whose); err != nil {
			return err
		}
	}
	minute, day := now.Truncate(time.Minute), now.Truncate(24*time.Hour)
	inMinute, inDay := minute.Add(time.Minute), day.Add(24*time.Hour)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var ofMinute, ofDay, lastOfMinute, lastOfDay int64
	if err := tx.QueryRow(`SELECT COUNT(*), COALESCE(MAX(id), 0), COUNT(minute), COALESCE(MAX(minute), 0)
		FROM (SELECT id, IIF(at >= ? AND at < ?, id, NULL) AS minute FROM audit WHERE caller_id = ? AND at >= ? AND at < ? AND refused = ?)`,
		minute.UnixMilli(), inMinute.UnixMilli(), e.CallerID, day.UnixMilli(), inDay.UnixMilli(), kind).Scan(&ofDay, &lastOfDay, &ofMinute, &lastOfMinute); err != nil {
		return err
	}
	switch {
	case ofDay >= keptPerDay:
		s.held[whose] = &heldEntries{day, inDay, lastOfDay, 1}
		return nil
	case ofMinute >= keptPerMinute:
		s.held[whose] = &heldEntries{minute, inMinute, lastOfMinute, 1}
		return nil
	}
	if _, err := tx.Exec(insertAudit, e.values(now, kind)...); err != nil {
		return err
	}
	return tx.Commit()
}

// writeHeld needs heldMu.
func (s *Store) writeHeld(whose limited) error {
	h := s.held[whose]
	if _, err := s.db.Exec(`UPDATE audit SET dropped = dropped + ? WHERE id = ?`, h.n, h.last); err != nil {
		return err
	}
	delete(s.held, whose)
	return nil
}

// writeDropped brings the counts in the database up to date.
func (s *Store) writeDropped() error {
	s.heldMu.Lock()
	defer s.heldMu.Unlock()
	for whose := range s.held {
		if err := s.writeHeld(whose); err != nil {
			return err
		}
	}
	return nil
}

// TurnsSince is how many turns a caller has started after since, and when the first of them was; the zero time if there is none. One
// without an outcome counts.
func (s *Store) TurnsSince(callerID string, since time.Time) (n int, oldest time.Time, err error) {
	var at int64
	err = s.db.QueryRow(`SELECT COUNT(*), COALESCE(MIN(at), 0) FROM audit WHERE caller_id = ? AND at > ? AND turn = 1`,
		callerID, since.UnixMilli()).Scan(&n, &at)
	if err != nil || n == 0 {
		return 0, time.Time{}, err
	}
	return n, time.UnixMilli(at), nil
}

// AuditRow is an entry as it was kept. Dropped is how many more of its kind were only counted, on the last one before the limit.
type AuditRow struct {
	ID int64
	Entry
	Dropped int
}

// Audit is up to limit of a caller's entries, the newest first; with before, only those with a smaller id.
func (s *Store) Audit(callerID string, before int64, limit int) ([]AuditRow, error) {
	if err := s.writeDropped(); err != nil {
		return nil, err
	}
	if before == 0 {
		before = math.MaxInt64
	}
	rows, err := s.db.Query(`SELECT id, at, caller_id, caller_name, action, execution_id, status, code, turn, dropped FROM audit
		WHERE caller_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, callerID, before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditRow{}
	for rows.Next() {
		var r AuditRow
		var at int64
		if err := rows.Scan(&r.ID, &at, &r.CallerID, &r.CallerName, &r.Action, &r.ExecutionID, &r.Status, &r.Code, &r.Turn, &r.Dropped); err != nil {
			return nil, err
		}
		r.At = time.UnixMilli(at)
		out = append(out, r)
	}
	return out, rows.Err()
}

// pruneBatch is how many entries are deleted at a time: nobody else can write meanwhile, and a turn or a revocation may have to.
const pruneBatch = 1000

// PruneAudit deletes the entries from before then. When ctx ends it stops between two batches.
func (s *Store) PruneAudit(ctx context.Context, then time.Time) (n int64, err error) {
	if err := s.writeDropped(); err != nil { // the row it belongs to may go, and its id to somebody else's
		return 0, err
	}
	for ctx.Err() == nil {
		res, err := s.db.Exec(`DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at < ? LIMIT ?)`, then.UnixMilli(), pruneBatch)
		if err != nil {
			return n, err
		}
		of, err := res.RowsAffected()
		n += of
		if err != nil || of < pruneBatch {
			return n, err
		}
	}
	return n, ctx.Err()
}
