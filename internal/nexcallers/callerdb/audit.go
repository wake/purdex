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
}

const insertAudit = `INSERT INTO audit (at, caller_id, caller_name, action, execution_id, status, code, turn, refused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`

func (e Entry) values(at time.Time, refused bool) []any {
	return []any{at.UnixMilli(), e.CallerID, e.CallerName, e.Action, e.ExecutionID, e.Status, e.Code, e.Turn, refused}
}

// Begin writes down what is about to be done. What cannot be written down is not to be done: the turns an hour are counted here.
func (s *Store) Begin(e Entry) (int64, error) {
	e.Status, e.Code = 0, ""
	res, err := s.db.Exec(insertAudit, e.values(s.now(), false)...)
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
	_, err := s.db.Exec(insertAudit, e.values(s.now(), false)...)
	return err
}

// Refused writes down a request that was turned away. Past either limit, the last one kept counts the rest.
func (s *Store) Refused(e Entry) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := s.now()
	var minute, day, last int64
	if err := tx.QueryRow(`SELECT COALESCE(SUM(at >= ?), 0), COUNT(*), COALESCE(MAX(id), 0) FROM audit WHERE caller_id = ? AND at >= ? AND refused = 1`,
		now.Truncate(time.Minute).UnixMilli(), e.CallerID, now.Truncate(24*time.Hour).UnixMilli()).Scan(&minute, &day, &last); err != nil {
		return err
	}
	if minute < refusedPerMinute && day < refusedPerDay {
		_, err = tx.Exec(insertAudit, e.values(now, true)...)
	} else {
		_, err = tx.Exec(`UPDATE audit SET dropped = dropped + 1 WHERE id = ?`, last)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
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
