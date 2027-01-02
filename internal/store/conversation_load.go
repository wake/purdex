package store

import (
	"context"
	"database/sql"
	"sync/atomic"
)

// conversationLoadCap is how many rows each measurement table keeps (up to conversationLoadPruneEvery-1 more between prunes).
const (
	conversationLoadCap        = 20000
	conversationLoadPruneEvery = 100
)

// ConversationRead is one daemon read of a conversation (conversation load measurement spec §1). Times are milliseconds.
type ConversationRead struct {
	At                                                            int64 // unix ms, when the request began
	Provider, SessionID, Kind, Cache, Outcome                     string
	GateMs, ResolveMs, LockMs, SearchMs, ParseMs, CopyMs, TotalMs float64
	Bytes, NewBytes, Turns                                        int64
	UptimeMs                                                      float64
}

// ConversationOpen is one time the App began showing a conversation (spec §3).
type ConversationOpen struct {
	At                        int64 // unix ms, when the daemon got it
	Provider, SessionID, View string
	Ms, ResolveMs             float64
	Outcome                   string
	Held, First               bool
}

// ConversationLoadStore keeps both measurements on the shared meta DB.
type ConversationLoadStore struct {
	db  *sql.DB
	cap int // tests lower it
	// rows written since the store was made, per table
	reads, opens atomic.Int64
}

// ConversationLoads returns the load measurement store backed by this MetaStore's DB.
func (m *MetaStore) ConversationLoads() *ConversationLoadStore {
	return &ConversationLoadStore{db: m.db, cap: conversationLoadCap}
}

func migrateConversationLoads(db *sql.DB) error {
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS conversation_reads (
			id         INTEGER PRIMARY KEY AUTOINCREMENT,
			at         INTEGER NOT NULL,
			provider   TEXT NOT NULL,
			session_id TEXT NOT NULL,
			kind       TEXT NOT NULL,
			cache      TEXT NOT NULL,
			outcome    TEXT NOT NULL,
			gate_ms    REAL NOT NULL,
			resolve_ms REAL NOT NULL,
			lock_ms    REAL NOT NULL,
			search_ms  REAL NOT NULL,
			parse_ms   REAL NOT NULL,
			copy_ms    REAL NOT NULL,
			total_ms   REAL NOT NULL,
			bytes      INTEGER NOT NULL,
			new_bytes  INTEGER NOT NULL,
			turns      INTEGER NOT NULL,
			uptime_ms  REAL NOT NULL
		);
		CREATE TABLE IF NOT EXISTS conversation_opens (
			id         INTEGER PRIMARY KEY AUTOINCREMENT,
			at         INTEGER NOT NULL,
			provider   TEXT NOT NULL,
			session_id TEXT NOT NULL,
			view       TEXT NOT NULL,
			ms         REAL NOT NULL,
			resolve_ms REAL NOT NULL,
			outcome    TEXT NOT NULL,
			held       INTEGER NOT NULL,
			first      INTEGER NOT NULL
		)`)
	return err
}

// AddRead records one read.
func (s *ConversationLoadStore) AddRead(ctx context.Context, r ConversationRead) error {
	return s.add(ctx, "conversation_reads", &s.reads, `INSERT INTO conversation_reads
		(at, provider, session_id, kind, cache, outcome, gate_ms, resolve_ms, lock_ms, search_ms, parse_ms, copy_ms, total_ms, bytes, new_bytes, turns, uptime_ms)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		r.At, r.Provider, r.SessionID, r.Kind, r.Cache, r.Outcome, r.GateMs, r.ResolveMs, r.LockMs, r.SearchMs, r.ParseMs, r.CopyMs, r.TotalMs,
		r.Bytes, r.NewBytes, r.Turns, r.UptimeMs)
}

// AddOpen records one open.
func (s *ConversationLoadStore) AddOpen(ctx context.Context, o ConversationOpen) error {
	return s.add(ctx, "conversation_opens", &s.opens, `INSERT INTO conversation_opens
		(at, provider, session_id, view, ms, resolve_ms, outcome, held, first) VALUES (?,?,?,?,?,?,?,?,?)`,
		o.At, o.Provider, o.SessionID, o.View, o.Ms, o.ResolveMs, o.Outcome, o.Held, o.First)
}

// add inserts one row and, on the first write after opening and every conversationLoadPruneEvery-th after it, prunes the
// table to its cap in the same transaction.
func (s *ConversationLoadStore) add(ctx context.Context, table string, written *atomic.Int64, insert string, args ...any) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, insert, args...); err != nil {
		return err
	}
	if (written.Add(1)-1)%conversationLoadPruneEvery == 0 {
		if _, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE id <= (SELECT MAX(id) FROM "+table+") - ?", s.cap); err != nil {
			return err
		}
	}
	return tx.Commit()
}
