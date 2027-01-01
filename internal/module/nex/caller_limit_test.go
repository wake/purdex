package nex

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"lab.protype.tw/wake/nexen/store"
)

// listedRows is a store whose page is page rows, 10 if that is 0.
type listedRows struct {
	rowsByID
	rows []store.Execution // Labels is the caller's label here
	err  error             // for the running ones
	then func()            // after each page
	page int
}

func (s *listedRows) List(ctx context.Context, o store.ListOptions) (store.ListPage, error) {
	if s.err != nil && o.State == store.StateRunning {
		return store.ListPage{}, s.err
	}
	var page store.ListPage
	for _, e := range s.rows {
		if e.State != o.State || e.Labels != o.Labels[callerLabel] || e.ArchivedAt != 0 && !o.IncludeArchived || e.ID <= o.Cursor {
			continue
		}
		if len(page.Items) == cmp.Or(s.page, 10) {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, e)
	}
	if s.then != nil {
		s.then()
	}
	return page, ctx.Err()
}

func admitFixture(t *testing.T) (*gatewayFixture, *listedRows, *time.Time) {
	f := newGatewayFixture(t, answerWith(200, ""))
	rows, now := &listedRows{}, time.UnixMilli(1_800_000_000_000)
	f.m.sys.store, f.m.callerNow = rows, func() time.Time { return now }
	return f, rows, &now
}

func (f *gatewayFixture) admit(t *testing.T) *refusal {
	t.Helper()
	unlock, err := f.m.lockCaller(context.Background(), f.id)
	require.NoError(t, err)
	defer unlock()
	return f.admitLocked(t)
}

// admitLocked needs the caller's lock.
func (f *gatewayFixture) admitLocked(t *testing.T) *refusal {
	c, ref := f.m.validCaller(f.id, "create")
	if ref != nil {
		return ref
	}
	g := &callerGateway{m: f.m, slot: make(chan struct{}, 1)}
	id, ref := g.admitTurn(httptest.NewRequest("POST", "/", nil), c, "create", "")
	assert.Equal(t, ref == nil, id != 0)
	return ref
}

func TestAdmit_Running(t *testing.T) {
	f, rows, _ := admitFixture(t)
	row := func(id, principal, label string, state store.State, archived int64) store.Execution {
		return store.Execution{ID: id, PrincipalID: principal, Labels: label, State: state, ArchivedAt: archived}
	}
	rows.rows = []store.Execution{
		row("a", callerPrincipal(f.m.opts.Config.HostID, otherID), f.id, store.StateQueued, 0), // with a forged label
		row("b", "pdx:"+f.m.opts.Config.HostID+"/tab-1", f.id, store.StateRunning, 0),
		row("c", f.self, f.id, store.StateIdle, 0),
		row("d", f.self, f.id, store.StateTerminated, 0),
		row("e", f.self, f.id, store.StateQueued, 1), // archived
	}
	assert.Nil(t, f.admit(t), "one of two")
	rows.rows = append(rows.rows, row("e", f.self, f.id, store.StateRunning, 1))
	assert.Nil(t, f.admit(t), "the same one, which has started in between")
	rows.rows = []store.Execution{
		row("a", f.self, f.id, store.StateQueued, 0),
		row("b", f.self, f.id, store.StateQueued, 1),
	}
	rows.then = func() { rows.rows[1].State = store.StateRunning }
	ref := f.admit(t)
	require.NotNil(t, ref, "one starts between the two looks")
	assert.Equal(t, 2, ref.Detail["running"])
	rows.then = nil
	rows.rows = []store.Execution{
		row("a", f.self, f.id, store.StateRunning, 0),
		row("e", callerPrincipal(f.m.opts.Config.HostID, otherID), f.id, store.StateQueued, 0),
		row("f", f.self, f.id, store.StateQueued, 1),
	}
	before := auditLines(t, f.m, f.id)
	ref = f.admit(t)
	require.NotNil(t, ref)
	w := httptest.NewRecorder()
	a := &callerAnswer{ResponseWriter: w}
	ref.write(a)
	assert.Equal(t, 429, w.Code)
	assert.Equal(t, "caller_busy", a.code)
	assert.JSONEq(t, `{"error":"caller_busy","code":"caller_busy","limit":2,"running":2}`, w.Body.String())
	assert.Equal(t, before, auditLines(t, f.m, f.id), "no turn is written down")
}

// More than a page cannot be counted page by page while they start and end, so it is too many.
func TestAdmit_MoreThanAPage(t *testing.T) {
	f, rows, _ := admitFixture(t)
	rows.page = 1
	rows.rows = []store.Execution{{ID: "a", PrincipalID: f.self, Labels: f.id, State: store.StateRunning}}
	assert.Nil(t, f.admit(t))
	rows.rows = append(rows.rows, store.Execution{ID: "b", PrincipalID: "pdx:x/tab-1", Labels: f.id, State: store.StateRunning})
	ref := f.admit(t)
	require.NotNil(t, ref)
	assert.Equal(t, "caller_busy", ref.Code)
}

// A turn counts from when it goes to the engine, not from when it was asked for.
func TestAdmit_CountsFromTheStart(t *testing.T) {
	f, rows, now := admitFixture(t)
	asked := *now
	rows.then = func() { *now = now.Add(4 * time.Second) } // twice
	require.Nil(t, f.admit(t))
	_, oldest, err := f.m.callers.TurnsSince(f.id, asked.Add(-time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 8*time.Second, oldest.Sub(asked))
}

func TestAdmit_Rate(t *testing.T) {
	f, rows, now := admitFixture(t)
	for range 29 {
		require.Nil(t, f.admit(t))
		*now = now.Add(time.Second)
	}
	// two for the last place, the second while the first is being looked at
	admit := func() chan *refusal {
		out := make(chan *refusal, 1)
		go func() {
			unlock, err := f.m.lockCaller(context.Background(), f.id)
			if err != nil {
				out <- &refusal{Code: err.Error()}
				return
			}
			defer unlock()
			out <- f.admitLocked(t)
		}()
		return out
	}
	looking, goOn := make(chan struct{}), make(chan struct{})
	rows.then = sync.OnceFunc(func() { close(looking); <-goOn })
	first := admit()
	<-looking
	rows.then = nil
	second := admit()
	select {
	case ref := <-second:
		t.Errorf("the second did not wait: %v", ref)
		second <- ref
	case <-time.After(100 * time.Millisecond): // passes however slow the host is
	}
	close(goOn)
	assert.Nil(t, <-first)
	one := <-second
	require.NotNil(t, one)
	assert.Equal(t, "caller_rate_limited", one.Code)

	retryAfter := func() string {
		ref := f.admit(t)
		require.NotNil(t, ref)
		assert.Equal(t, "caller_rate_limited", ref.Code)
		w := httptest.NewRecorder()
		ref.write(w)
		assert.Equal(t, 429, w.Code)
		return w.Header().Get("Retry-After")
	}
	assert.Equal(t, "3571", retryAfter(), "the first was 29 seconds ago")
	start := now.Add(-29 * time.Second)
	*now = start.Add(time.Hour - 1500*time.Millisecond)
	assert.Equal(t, "2", retryAfter())
	*now = start.Add(time.Hour - time.Millisecond)
	assert.Equal(t, "1", retryAfter())
	*now = start.Add(-24 * time.Hour)
	assert.Equal(t, "3600", retryAfter(), "the clock was set back")
	*now = start.Add(time.Hour)
	assert.Nil(t, f.admit(t), "the first is an hour ago")
	assert.Equal(t, "1", retryAfter(), "and only the first")
}

func TestAdmit_FailClosed(t *testing.T) {
	f, rows, _ := admitFixture(t)
	rows.err = errors.New(secretMail)
	ref := f.admit(t)
	require.NotNil(t, ref)
	assert.Equal(t, refusal{Status: 503, Code: "nex_unavailable"}, *ref)
	assert.NotContains(t, f.logs.String(), secretMail)
	rows.err = nil

	// revoked while it waits for the lock
	unlock, err := f.m.lockCaller(context.Background(), f.id)
	require.NoError(t, err)
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = f.m.lockCaller(gone, f.id)
	assert.ErrorIs(t, err, context.Canceled, "nobody waits for a client that is gone")
	for range 50 { // nor is it given a lock that is free
		_, err = f.m.lockCaller(gone, "free")
		require.ErrorIs(t, err, context.Canceled)
	}
	_, err = f.m.lockCaller(context.Background(), otherID)
	assert.NoError(t, err, "another caller has its own")
	got := make(chan *refusal, 1)
	go func() { got <- f.admit(t) }()
	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code)
	unlock()
	ref = <-got
	require.NotNil(t, ref)
	assert.Equal(t, refusal{Status: 401, Code: "unauthorized"}, *ref)
}

// One that has no turns left does not have the engine's database read.
func TestAdmit_RateFirst(t *testing.T) {
	f, rows, _ := admitFixture(t)
	for range 30 {
		require.Nil(t, f.admit(t))
	}
	rows.then = func() { t.Error("read") }
	ref := f.admit(t)
	require.NotNil(t, ref)
	assert.Equal(t, "caller_rate_limited", ref.Code)
}

// A turn that cannot be written down is not started.
func TestAdmit_NoAudit(t *testing.T) {
	for _, tc := range []struct{ name, sql string }{
		// reading it fails, and writing does not
		{"counted", `DROP TABLE audit;
			CREATE VIEW audit AS SELECT 1 AS id, abs(-9223372036854775807 - 1) AS at, '' || abs(-9223372036854775807 - 1) AS caller_id, '' AS caller_name, '' AS action,
				'' AS execution_id, 0 AS status, '' AS code, 1 AS turn, 0 AS refused;
			CREATE TRIGGER yes INSTEAD OF INSERT ON audit BEGIN SELECT 1; END`},
		{"written", `CREATE TRIGGER no BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'no'); END`},
	} {
		f, _, _ := admitFixture(t)
		auditsWritten(f.m)
		db, err := sql.Open("sqlite", auditPath(f.m))
		require.NoError(t, err)
		_, err = db.Exec(tc.sql)
		require.NoError(t, err)
		require.NoError(t, db.Close())
		ref := f.admit(t)
		require.NotNil(t, ref, tc.name)
		assert.Equal(t, refusal{Status: 503, Code: "audit_unavailable"}, *ref, tc.name)
	}
}
