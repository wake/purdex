package callerdb

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

type auditRow struct {
	Action, ExecutionID, Code string
	Status, Dropped           int
}

func auditOf(t *testing.T, s *Store, callerID string) []auditRow {
	t.Helper()
	require.NoError(t, s.writeDropped())
	rows, err := s.db.Query(`SELECT action, execution_id, code, status, dropped FROM audit WHERE caller_id = ? ORDER BY id`, callerID)
	require.NoError(t, err)
	defer rows.Close()
	out := []auditRow{}
	for rows.Next() {
		var r auditRow
		require.NoError(t, rows.Scan(&r.Action, &r.ExecutionID, &r.Code, &r.Status, &r.Dropped))
		out = append(out, r)
	}
	require.NoError(t, rows.Err())
	return out
}

func TestAudit_TurnsSince(t *testing.T) {
	start := time.UnixMilli(1_800_000_000_000)
	ck := &clock{start}
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, ck.now)
	since := func() (int, time.Time) {
		n, oldest, err := s.TurnsSince("a", ck.t.Add(-time.Hour))
		require.NoError(t, err)
		return n, oldest
	}
	n, oldest := since()
	assert.Zero(t, n)
	assert.True(t, oldest.IsZero())

	_, err := s.Begin(Entry{CallerID: "a", Action: "create", Turn: true}) // never finished
	require.NoError(t, err)
	ck.t = start.Add(time.Second)
	id, err := s.Begin(Entry{CallerID: "a", Action: "send", Turn: true})
	require.NoError(t, err)
	require.NoError(t, s.Finish(id, "x", 409, "execution_busy"))
	for _, e := range []Entry{{CallerID: "a", Action: "archive"}, {CallerID: "b", Action: "create", Turn: true}} {
		_, err := s.Begin(e)
		require.NoError(t, err)
	}
	require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "create", Status: 429}))

	ck.t = start.Add(time.Hour - time.Second)
	n, oldest = since()
	assert.Equal(t, 2, n)
	assert.True(t, oldest.Equal(start), "%v", oldest)
	ck.t = start.Add(time.Hour)
	n, oldest = since()
	assert.Equal(t, 1, n, "the one of an hour ago is out")
	assert.True(t, oldest.Equal(start.Add(time.Second)), "%v", oldest)

	require.NoError(t, s.Close())
	s = openAt(t, path, ck.now)
	n, _ = since()
	assert.Equal(t, 1, n, "after a restart")
}

func TestAudit_Outcome(t *testing.T) {
	s := open(t)
	id, err := s.Begin(Entry{CallerID: "a", Action: "create", Status: 200, Code: "early"})
	require.NoError(t, err)
	assert.Equal(t, []auditRow{{Action: "create"}}, auditOf(t, s, "a"), "no outcome yet")
	require.NoError(t, s.Finish(id, "x", 201, ""))
	require.NoError(t, s.Record(Entry{CallerID: "a", Action: "caller_revoke", Status: 200}))
	assert.Equal(t, []auditRow{{Action: "create", ExecutionID: "x", Status: 201}, {Action: "caller_revoke", Status: 200}}, auditOf(t, s, "a"))
}

// What was done and what was refused have the same limits, and neither uses up the other's.
func TestAudit_Cap(t *testing.T) {
	for _, kind := range []int{refused, done} {
		ck := &clock{time.UnixMilli(1_800_000_000_000).Truncate(time.Minute)}
		s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
		write, other := s.Refused, s.Done
		if kind == done {
			write, other = other, write
		}
		add := func(caller string, n int) {
			for range n {
				require.NoError(t, write(Entry{CallerID: caller, Action: "get", Status: 404, Code: "execution_not_found"}))
			}
		}
		dropped := func(caller string) (kept, dropped int) {
			rows := auditOf(t, s, caller)
			for _, r := range rows {
				dropped += r.Dropped
			}
			return len(rows), dropped
		}
		add("a", 50)
		ck.t = ck.t.Add(59 * time.Second)
		add("a", 50)
		add("b", 1)
		kept, more := dropped("a")
		assert.Equal(t, []int{60, 40}, []int{kept, more})
		assert.Equal(t, 40, auditOf(t, s, "a")[59].Dropped, "on the last one")
		kept, more = dropped("b")
		assert.Equal(t, []int{1, 0}, []int{kept, more}, "each caller has its own")
		require.NoError(t, other(Entry{CallerID: "a", Action: "other"}))
		add("a", 2)
		rows := auditOf(t, s, "a")
		require.Len(t, rows, 61)
		assert.Equal(t, auditRow{Action: "other"}, rows[60], "the other kind has its own")
		assert.Equal(t, 42, rows[59].Dropped)
		ck.t = ck.t.Add(time.Second)
		add("a", 1)
		kept, more = dropped("a")
		assert.Equal(t, []int{62, 42}, []int{kept, more}, "the next minute")
	}
}

// Past the limit of both at once, each is counted on its own last one.
func TestAudit_CapOfBoth(t *testing.T) {
	ck := &clock{time.UnixMilli(1_800_000_000_000).Truncate(time.Minute)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	for i := range 90 {
		if i < 70 {
			require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "refused"}))
		}
		require.NoError(t, s.Done(Entry{CallerID: "a", Action: "done"}))
	}
	kept, dropped := map[string]int{}, map[string]int{}
	for _, r := range auditOf(t, s, "a") {
		kept[r.Action]++
		dropped[r.Action] += r.Dropped
	}
	assert.Equal(t, map[string]int{"refused": 60, "done": 60}, kept)
	assert.Equal(t, map[string]int{"refused": 10, "done": 30}, dropped)
}

// A client that is refused all day, as fast as the minute allows.
func TestAudit_RefusedDay(t *testing.T) {
	ck := &clock{time.UnixMilli(1_800_000_000_000).Truncate(24 * time.Hour)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	refuse := func() { require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404})) }
	for i := range 1200 {
		if i > 0 && i%60 == 0 {
			ck.t = ck.t.Add(time.Minute)
		}
		refuse()
	}
	rows := auditOf(t, s, "a")
	assert.Len(t, rows, 1000)
	assert.Equal(t, 200, rows[999].Dropped)
	ck.t = ck.t.Add(24 * time.Hour)
	refuse()
	assert.Len(t, auditOf(t, s, "a"), 1001, "the next day")
}

// What is past a limit does not go to the database one by one: a caller that keeps asking is not to hold up a revocation.
func TestAudit_RefusedUnwritten(t *testing.T) {
	ck := &clock{time.UnixMilli(1_800_000_000_000).Truncate(time.Minute)}
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, ck.now)
	refuse := func() { require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404})) }
	for range 61 {
		refuse()
	}
	dropped := func() (n int) {
		require.NoError(t, s.db.QueryRow(`SELECT SUM(dropped) FROM audit`).Scan(&n))
		return n
	}
	before := dropped()
	refuse()
	refuse()
	assert.Equal(t, before, dropped(), "held back")
	ck.t = ck.t.Add(time.Minute)
	refuse()
	assert.Equal(t, 3, dropped(), "written with the next one that is kept")
	for range 62 {
		refuse()
	}
	require.NoError(t, s.Close())
	s = openAt(t, path, ck.now)
	assert.Equal(t, 6, dropped(), "or when the store is closed")
}

// A clock that is set back finds the limits of the minute and the day it is in.
func TestAudit_RefusedClockBack(t *testing.T) {
	midnight := time.UnixMilli(1_800_000_000_000).Truncate(24 * time.Hour)
	ck := &clock{midnight}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	for range 70 {
		require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404}))
	}
	ck.t = midnight.Add(-time.Second)
	require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "late", Status: 404}))
	rows := auditOf(t, s, "a")
	require.Len(t, rows, 61)
	assert.Equal(t, []int{10, 0}, []int{rows[59].Dropped, rows[60].Dropped})
}

// And of two minutes of one day that are full, each counts its own.
func TestAudit_RefusedClockBackInDay(t *testing.T) {
	noon := time.UnixMilli(1_800_000_000_000).Truncate(24 * time.Hour).Add(12 * time.Hour)
	ck := &clock{noon}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	for _, step := range []struct {
		at time.Duration
		n  int
	}{{0, 60}, {time.Minute, 60}, {0, 5}} {
		ck.t = noon.Add(step.at)
		for range step.n {
			require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404}))
		}
	}
	rows := auditOf(t, s, "a")
	require.Len(t, rows, 120)
	assert.Equal(t, []int{5, 0}, []int{rows[59].Dropped, rows[119].Dropped})
}

// An entry has the time of what it is about, which can be well before it is written, and counts in that minute.
func TestAudit_At(t *testing.T) {
	noon := time.UnixMilli(1_800_000_000_000).Truncate(time.Hour)
	ck := &clock{noon.Add(time.Minute)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	require.NoError(t, s.Record(Entry{CallerID: "a", Action: "caller_revoke"}))
	for range 61 {
		require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404, At: noon}))
	}
	require.NoError(t, s.Refused(Entry{CallerID: "a", Action: "get", Status: 404}))
	rows := auditOf(t, s, "a")
	require.Len(t, rows, 1+60+1, "the next minute is not full")
	assert.Equal(t, 1, rows[60].Dropped)
	var early int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM audit WHERE at = ?`, noon.UnixMilli()).Scan(&early))
	assert.Equal(t, 60, early)
}

// v1File is the file of the version that had no audit, as that version made it, with one caller in it.
func v1File(t *testing.T) (path, token string) {
	path, token = filepath.Join(t.TempDir(), "c.db"), nexcallers.TokenPrefix+strings.Repeat("a", 64)
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE callers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			token_hash BLOB NOT NULL UNIQUE,
			dir TEXT NOT NULL,
			models TEXT NOT NULL,
			efforts TEXT NOT NULL,
			writable_paths TEXT NOT NULL,
			max_running INTEGER NOT NULL,
			max_turns_per_hour INTEGER NOT NULL,
			max_turn_seconds INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			last_used_at INTEGER NOT NULL DEFAULT 0,
			revoked_at INTEGER NOT NULL DEFAULT 0
		);
		PRAGMA user_version = 1;`)
	require.NoError(t, err)
	hash := nexcallers.Hash(token)
	_, err = db.Exec(`INSERT INTO callers VALUES ('nc_000000000001', 'chat', ?, '/r/chat', '["haiku"]', '["low"]', '[]', 2, 30, 300, 1, 0, 0)`, hash[:])
	require.NoError(t, err)
	return path, token
}

// A file of the version before the audit keeps its callers, and that version can still open it: a daemon can be put back.
func TestStore_AddsAudit(t *testing.T) {
	path, token := v1File(t)
	s := openAt(t, path, time.Now)
	got, ok := s.Authenticate(token)
	assert.True(t, ok)
	assert.Equal(t, "chat", got.Name)
	require.NoError(t, s.Record(Entry{CallerID: got.ID, Action: "x"}))
	assert.Len(t, auditOf(t, s, got.ID), 1)
	var v int
	require.NoError(t, s.db.QueryRow(`PRAGMA user_version`).Scan(&v))
	assert.Equal(t, 1, v)
}

// When the table cannot be added the file stays as it was.
func TestStore_AddsAuditFails(t *testing.T) {
	path, token := v1File(t)
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE audit (x)`) // no column to index
	require.NoError(t, err)
	_, err = Open(path, time.Now)
	require.Error(t, err)
	_, err = db.Exec(`DROP TABLE audit`)
	require.NoError(t, err)
	_, ok := openAt(t, path, time.Now).Authenticate(token)
	assert.True(t, ok)
}

func TestAudit_Page(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), func() time.Time { return now })
	for i := range 5 {
		require.NoError(t, s.Record(Entry{CallerID: "a", CallerName: "chat", Action: "create", ExecutionID: "x", Status: 200 + i, Turn: true}))
		require.NoError(t, s.Record(Entry{CallerID: "b", Action: "create"}))
	}
	page := func(before int64, limit int) (ids []int64) {
		rows, err := s.Audit("a", before, limit)
		require.NoError(t, err)
		for _, r := range rows {
			ids = append(ids, r.ID)
		}
		return ids
	}
	assert.Equal(t, []int64{9, 7}, page(0, 2))
	assert.Equal(t, []int64{5, 3}, page(7, 2))
	assert.Equal(t, []int64{1}, page(3, 2))
	rows, err := s.Audit("a", 0, 1)
	require.NoError(t, err)
	assert.Equal(t, []AuditRow{{ID: 9, Entry: Entry{CallerID: "a", CallerName: "chat", Action: "create", ExecutionID: "x", Status: 204, Turn: true, At: now}}}, rows)

	for range keptPerMinute + 3 {
		require.NoError(t, s.Refused(Entry{CallerID: "c", Status: 403}))
	}
	rows, err = s.Audit("c", 0, 1)
	require.NoError(t, err)
	assert.Equal(t, 3, rows[0].Dropped, "up to date")
}

func TestAudit_Prune(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), func() time.Time { return now })
	then := now.Add(-time.Hour)
	_, err := s.db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO audit (at, caller_id, caller_name, action, execution_id, status, code, turn) SELECT ?, 'a', '', 'old', '', 0, '', 0 FROM n`,
		2*pruneBatch+1, then.UnixMilli()-1)
	require.NoError(t, err)
	require.NoError(t, s.Record(Entry{CallerID: "a", Action: "just", At: then}))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	n, err := s.PruneAudit(ctx, then)
	assert.ErrorIs(t, err, context.Canceled)
	assert.Zero(t, n)
	n, err = s.PruneAudit(context.Background(), then)
	require.NoError(t, err)
	assert.EqualValues(t, 2*pruneBatch+1, n)
	assert.Equal(t, []auditRow{{Action: "just"}}, auditOf(t, s, "a"))
}

// It looks only at what is to go: whoever wants to write waits meanwhile.
func TestAudit_PruneUsesIndex(t *testing.T) {
	s := open(t)
	rows, err := s.db.Query(`EXPLAIN QUERY PLAN SELECT id FROM audit WHERE at < ? LIMIT ?`, 1, 1)
	require.NoError(t, err)
	defer rows.Close()
	require.True(t, rows.Next())
	var id, parent, unused int
	var detail string
	require.NoError(t, rows.Scan(&id, &parent, &unused, &detail))
	assert.Contains(t, detail, "audit_at (at<?)")
}

// The count of what was not kept goes with its row. The next row, which has its id, is somebody else's.
func TestAudit_PruneTakesTheCount(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), func() time.Time { return now })
	for range keptPerMinute + 3 {
		require.NoError(t, s.Refused(Entry{CallerID: "a", Status: 403}))
	}
	now = now.Add(time.Hour)
	_, err := s.PruneAudit(context.Background(), now)
	require.NoError(t, err)
	for range keptPerMinute {
		require.NoError(t, s.Record(Entry{CallerID: "b", Action: "create"}))
	}
	for _, r := range auditOf(t, s, "b") {
		assert.Zero(t, r.Dropped)
	}
}
