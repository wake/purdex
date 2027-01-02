package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func openLoads(t *testing.T, path string) (*MetaStore, *ConversationLoadStore) {
	t.Helper()
	m, err := OpenMeta(path)
	require.NoError(t, err)
	t.Cleanup(func() { m.Close() })
	return m, m.ConversationLoads()
}

func count(t *testing.T, db *sql.DB, table string) (n, oldest int) {
	t.Helper()
	require.NoError(t, db.QueryRow("SELECT COUNT(*), COALESCE(MIN(at),0) FROM "+table).Scan(&n, &oldest))
	return n, oldest
}

func TestConversationLoads_WritesEveryColumn(t *testing.T) {
	m, s := openLoads(t, ":memory:")
	read := ConversationRead{At: 1, Provider: "claude", SessionID: "s", Kind: "newest", Cache: "first", Outcome: "ok",
		GateMs: 1.5, ResolveMs: 2.5, LockMs: 3.5, SearchMs: 4.5, ParseMs: 5.5, CopyMs: 6.5, TotalMs: 30.5,
		Bytes: 100, NewBytes: 40, Turns: 7, UptimeMs: 9.5}
	require.NoError(t, s.AddRead(context.Background(), read))
	var got ConversationRead
	require.NoError(t, m.db.QueryRow(`SELECT at, provider, session_id, kind, cache, outcome, gate_ms, resolve_ms, lock_ms, search_ms, parse_ms, copy_ms, total_ms, bytes, new_bytes, turns, uptime_ms FROM conversation_reads`).Scan(
		&got.At, &got.Provider, &got.SessionID, &got.Kind, &got.Cache, &got.Outcome, &got.GateMs, &got.ResolveMs, &got.LockMs, &got.SearchMs, &got.ParseMs, &got.CopyMs, &got.TotalMs, &got.Bytes, &got.NewBytes, &got.Turns, &got.UptimeMs))
	assert.Equal(t, read, got)

	open := ConversationOpen{At: 2, Provider: "claude", SessionID: "s", View: "deck", Ms: 12.5, ResolveMs: 3.5, Outcome: "shown", Held: true, First: true}
	require.NoError(t, s.AddOpen(context.Background(), open))
	var o ConversationOpen
	require.NoError(t, m.db.QueryRow(`SELECT at, provider, session_id, view, ms, resolve_ms, outcome, held, first FROM conversation_opens`).Scan(
		&o.At, &o.Provider, &o.SessionID, &o.View, &o.Ms, &o.ResolveMs, &o.Outcome, &o.Held, &o.First))
	assert.Equal(t, open, o)
}

func TestConversationLoads_KeepsTheNewestUpToTheCap(t *testing.T) {
	m, s := openLoads(t, ":memory:")
	s.cap = 150
	ctx := context.Background()
	for i := 1; i <= 101; i++ { // prunes on the 1st and the 101st
		require.NoError(t, s.AddRead(ctx, ConversationRead{At: int64(i)}))
		require.NoError(t, s.AddOpen(ctx, ConversationOpen{At: int64(i)}))
	}
	n, oldest := count(t, m.db, "conversation_reads")
	assert.Equal(t, []int{101, 1}, []int{n, oldest}, "under the cap nothing is deleted")
	for i := 102; i <= 201; i++ { // the 201st prunes back to the cap
		require.NoError(t, s.AddRead(ctx, ConversationRead{At: int64(i)}))
	}
	n, oldest = count(t, m.db, "conversation_reads")
	assert.Equal(t, []int{150, 52}, []int{n, oldest})
	n, oldest = count(t, m.db, "conversation_opens")
	assert.Equal(t, []int{101, 1}, []int{n, oldest}, "the other table has its own count")
}

func TestConversationLoads_ReopenPrunesOnTheFirstWriteAndOldDBsGainTheTables(t *testing.T) {
	path := filepath.Join(t.TempDir(), "meta.db")
	m, err := OpenMeta(path)
	require.NoError(t, err)
	_, err = m.db.Exec(`INSERT INTO session_meta (tmux_id) VALUES ('kept'); DROP TABLE IF EXISTS conversation_reads; DROP TABLE IF EXISTS conversation_opens`)
	require.NoError(t, err)
	require.NoError(t, m.Close())

	m, s := openLoads(t, path)
	var kept string
	require.NoError(t, m.db.QueryRow(`SELECT tmux_id FROM session_meta`).Scan(&kept))
	assert.Equal(t, "kept", kept)
	ctx := context.Background()
	for i := 1; i <= 20; i++ {
		require.NoError(t, s.AddOpen(ctx, ConversationOpen{At: int64(i)}))
	}
	require.NoError(t, m.Close())
	m, s = openLoads(t, path)
	s.cap = 5
	require.NoError(t, s.AddOpen(ctx, ConversationOpen{At: 21}))
	n, oldest := count(t, m.db, "conversation_opens")
	assert.Equal(t, []int{5, 17}, []int{n, oldest})
}
