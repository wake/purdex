package quota

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	_ "modernc.org/sqlite"

	"github.com/wake/purdex/internal/quota"
)

const (
	dbFileMode = 0o600
	day        = 24 * 60 * 60 * 1000 // milliseconds
)

// Store keeps the readings and which account each statusLine session first showed up under (quota.db).
type Store struct{ db *sql.DB }

// OpenStore opens (and migrates) the file, creating it owner-only along with its WAL sidecars.
func OpenStore(path string) (*Store, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, dbFileMode)
	if err != nil {
		return nil, errors.New("open quota db: cannot create the file")
	}
	f.Close()
	if err := os.Chmod(path, dbFileMode); err != nil {
		return nil, errors.New("open quota db: cannot restrict the file")
	}
	db, err := sql.Open("sqlite", path+"?_pragma=journal_mode(wal)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, fmt.Errorf("open quota db: %w", err)
	}
	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS readings (
			provider   TEXT NOT NULL,
			account_id TEXT NOT NULL,
			value      TEXT NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (provider, account_id)
		);
		CREATE TABLE IF NOT EXISTS sessions (
			session_id TEXT PRIMARY KEY,
			provider   TEXT NOT NULL,
			account_id TEXT NOT NULL,
			at         INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS schedule (
			provider   TEXT NOT NULL,
			account_id TEXT NOT NULL,
			last_start INTEGER NOT NULL,
			next_at    INTEGER NOT NULL,
			backoff_ms INTEGER NOT NULL,
			rejected   TEXT NOT NULL,
			PRIMARY KEY (provider, account_id)
		);`); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate quota db: %w", err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.Chmod(path+suffix, dbFileMode); err != nil && !errors.Is(err, os.ErrNotExist) {
			db.Close()
			return nil, errors.New("open quota db: cannot restrict a sidecar file")
		}
	}
	return &Store{db: db}, nil
}

// Readings loads every stored reading; a row that does not parse is skipped, not fatal.
func (s *Store) Readings() ([]quota.Reading, error) {
	rows, err := s.db.Query(`SELECT value FROM readings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []quota.Reading
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		var r quota.Reading
		if json.Unmarshal([]byte(v), &r) != nil || r.Provider == "" || r.AccountID == "" {
			log.Printf("[quota] skipping an unreadable stored reading")
			continue
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Put stores one reading.
func (s *Store) Put(r quota.Reading, at int64) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT INTO readings (provider, account_id, value, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT (provider, account_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		r.Provider, r.AccountID, string(b), at)
	return err
}

func unixMilli(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

func fromMilli(ms int64) time.Time {
	if ms == 0 {
		return time.Time{}
	}
	return time.UnixMilli(ms)
}

// Slots loads the schedule of every (provider, account).
func (s *Store) Slots() (map[slotKey]*slot, error) {
	rows, err := s.db.Query(`SELECT provider, account_id, last_start, next_at, backoff_ms, rejected FROM schedule`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[slotKey]*slot{}
	for rows.Next() {
		var k slotKey
		var last, next, backoff int64
		var sl slot
		if err := rows.Scan(&k.provider, &k.account, &last, &next, &backoff, &sl.rejected); err != nil {
			return nil, err
		}
		sl.lastStart, sl.nextAt, sl.backoff = fromMilli(last), fromMilli(next), time.Duration(backoff)*time.Millisecond
		out[k] = &sl
	}
	return out, rows.Err()
}

// PutSlot stores one schedule row.
func (s *Store) PutSlot(k slotKey, sl slot) error {
	_, err := s.db.Exec(`INSERT INTO schedule (provider, account_id, last_start, next_at, backoff_ms, rejected) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (provider, account_id) DO UPDATE SET last_start = excluded.last_start, next_at = excluded.next_at,
		backoff_ms = excluded.backoff_ms, rejected = excluded.rejected`,
		k.provider, k.account, unixMilli(sl.lastStart), unixMilli(sl.nextAt), sl.backoff.Milliseconds(), sl.rejected)
	return err
}

// Seen records the account a session first showed up under (kept for good: a forgotten session would be filed under whoever is logged
// in when it comes back) and returns the account on record: the new one the first time, the
// earlier one after. Its time moves at most once a day.
func (s *Store) Seen(sessionID, provider, accountID string, now int64) (string, error) {
	if _, err := s.db.Exec(`INSERT OR IGNORE INTO sessions (session_id, provider, account_id, at) VALUES (?, ?, ?, ?)`, sessionID, provider, accountID, now); err != nil {
		return "", err
	}
	if _, err := s.db.Exec(`UPDATE sessions SET at = ? WHERE session_id = ? AND at < ?`, now, sessionID, now-day); err != nil {
		return "", err
	}
	var rec string
	err := s.db.QueryRow(`SELECT account_id FROM sessions WHERE session_id = ?`, sessionID).Scan(&rec)
	return rec, err
}

// Sessions is session id -> account of the sessions seen since the given time, newest first up to limit.
func (s *Store) Sessions(since int64, limit int) (map[string]string, error) {
	rows, err := s.db.Query(`SELECT session_id, account_id FROM sessions WHERE at >= ? ORDER BY at DESC LIMIT ?`, since, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, account string
		if err := rows.Scan(&id, &account); err != nil {
			return nil, err
		}
		out[id] = account
	}
	return out, rows.Err()
}

// Close releases the database.
func (s *Store) Close() error { return s.db.Close() }
