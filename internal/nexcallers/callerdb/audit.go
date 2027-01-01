package callerdb

import "time"

// How many refused requests of a caller are kept a minute, and a (UTC) day. The rest are only counted, so that a client that keeps
// asking does not fill the disk.
const (
	refusedPerMinute = 60
	refusedPerDay    = 1000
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
	CREATE INDEX IF NOT EXISTS audit_caller_at ON audit (caller_id, at);`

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

const insertAudit = `INSERT INTO audit (at, caller_id, caller_name, action, execution_id, status, code, turn, refused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`

func (e Entry) values(at time.Time, refused bool) []any {
	return []any{at.UnixMilli(), e.CallerID, e.CallerName, e.Action, e.ExecutionID, e.Status, e.Code, e.Turn, refused}
}

// Begin writes down what is about to be done. What cannot be written down is not to be done: the turns an hour are counted here.
func (s *Store) Begin(e Entry) (int64, error) {
	e.Status, e.Code = 0, ""
	res, err := s.db.Exec(insertAudit, e.values(s.at(e), false)...)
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
	_, err := s.db.Exec(insertAudit, e.values(s.at(e), false)...)
	return err
}

// heldRefusals is the refusals of a caller that are past a limit and not in the database yet.
type heldRefusals struct {
	from, until time.Time // while the limit holds
	last        int64     // the row to count them on
	n           int
}

// Refused writes down a request that was turned away. Past either limit the last one kept counts the rest, all at once with the next
// one that is kept: a caller that keeps asking is not to keep the database from a revocation.
func (s *Store) Refused(e Entry) error {
	s.refusedMu.Lock()
	defer s.refusedMu.Unlock()
	now, h := s.at(e), s.held[e.CallerID]
	if h != nil {
		if !now.Before(h.from) && now.Before(h.until) {
			h.n++
			return nil
		}
		if err := s.writeHeld(e.CallerID); err != nil {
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
		FROM (SELECT id, IIF(at >= ? AND at < ?, id, NULL) AS minute FROM audit WHERE caller_id = ? AND at >= ? AND at < ? AND refused = 1)`,
		minute.UnixMilli(), inMinute.UnixMilli(), e.CallerID, day.UnixMilli(), inDay.UnixMilli()).Scan(&ofDay, &lastOfDay, &ofMinute, &lastOfMinute); err != nil {
		return err
	}
	switch {
	case ofDay >= refusedPerDay:
		s.held[e.CallerID] = &heldRefusals{day, inDay, lastOfDay, 1}
		return nil
	case ofMinute >= refusedPerMinute:
		s.held[e.CallerID] = &heldRefusals{minute, inMinute, lastOfMinute, 1}
		return nil
	}
	if _, err := tx.Exec(insertAudit, e.values(now, true)...); err != nil {
		return err
	}
	return tx.Commit()
}

// writeHeld needs refusedMu.
func (s *Store) writeHeld(callerID string) error {
	h := s.held[callerID]
	if _, err := s.db.Exec(`UPDATE audit SET dropped = dropped + ? WHERE id = ?`, h.n, h.last); err != nil {
		return err
	}
	delete(s.held, callerID)
	return nil
}

// writeDropped brings the counts in the database up to date.
func (s *Store) writeDropped() error {
	s.refusedMu.Lock()
	defer s.refusedMu.Unlock()
	for id := range s.held {
		if err := s.writeHeld(id); err != nil {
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
