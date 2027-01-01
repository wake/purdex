package callerdb

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type auditRow struct {
	Action, ExecutionID, Code string
	Status, Dropped           int
}

func auditOf(t *testing.T, s *Store, callerID string) []auditRow {
	t.Helper()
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

func TestAudit_RefusedCap(t *testing.T) {
	ck := &clock{time.UnixMilli(1_800_000_000_000).Truncate(time.Minute)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	refuse := func(caller string, n int) {
		for range n {
			require.NoError(t, s.Refused(Entry{CallerID: caller, Action: "get", Status: 404, Code: "execution_not_found"}))
		}
	}
	dropped := func(caller string) (kept, dropped int) {
		rows := auditOf(t, s, caller)
		for _, r := range rows {
			dropped += r.Dropped
		}
		return len(rows), dropped
	}
	refuse("a", 50)
	ck.t = ck.t.Add(59 * time.Second)
	refuse("a", 50)
	refuse("b", 1)
	kept, more := dropped("a")
	assert.Equal(t, []int{60, 40}, []int{kept, more})
	assert.Equal(t, 40, auditOf(t, s, "a")[59].Dropped, "on the last one")
	kept, more = dropped("b")
	assert.Equal(t, []int{1, 0}, []int{kept, more}, "each caller has its own")
	ck.t = ck.t.Add(time.Second)
	refuse("a", 1)
	kept, more = dropped("a")
	assert.Equal(t, []int{61, 40}, []int{kept, more}, "the next minute")
}

// A file of the version that had no audit keeps its callers.
func TestStore_MigratesFromV1(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, time.Now)
	c, token := create(t, s, "chat", "/r/chat")
	_, err := s.db.Exec(`DROP TABLE audit; PRAGMA user_version = 1`)
	require.NoError(t, err)
	require.NoError(t, s.Close())
	s = openAt(t, path, time.Now)
	got, ok := s.Authenticate(token)
	assert.True(t, ok)
	assert.Equal(t, c.ID, got.ID)
	require.NoError(t, s.Record(Entry{CallerID: c.ID, Action: "x"}))
	var v int
	require.NoError(t, s.db.QueryRow(`PRAGMA user_version`).Scan(&v))
	assert.Equal(t, schemaVersion, v)
}
