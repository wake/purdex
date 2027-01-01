package nex

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// fakeRuns is the engine's database as the sweep sees it.
type fakeRuns struct {
	mu                        sync.Mutex
	rows                      map[string]store.Execution
	turns                     map[string]store.Turn // the running one, by execution
	waiting                   []string
	reading                   func() // at each look at what runs
	slow                      string // the execution whose Get takes until its context ends
	getErr, turnsErr, waitErr error
}

func (s *fakeRuns) Get(ctx context.Context, id string) (store.Execution, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == s.slow {
		<-ctx.Done()
		return store.Execution{}, ctx.Err()
	}
	if ctx.Err() != nil {
		return store.Execution{}, ctx.Err()
	}
	if s.getErr != nil {
		return store.Execution{}, s.getErr
	}
	e, ok := s.rows[id]
	if !ok {
		return e, store.ErrNotFound
	}
	return e, nil
}

func (s *fakeRuns) List(_ context.Context, o store.ListOptions) (page store.ListPage, _ error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.rows {
		if e.State == o.State {
			page.Items = append(page.Items, e)
		}
	}
	return page, nil
}

func (s *fakeRuns) RunningTurns(context.Context) (out []store.Turn, err error) {
	if s.reading != nil {
		s.reading()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.turns {
		out = append(out, t)
	}
	return out, s.turnsErr
}

func (s *fakeRuns) ExecutionsWithPendingTurns(context.Context) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.waiting), s.waitErr
}

// run adds an execution whose turn began at started.
func (s *fakeRuns) run(id, principal string, started time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rows[id] = store.Execution{ID: id, PrincipalID: principal, State: store.StateRunning}
	s.turns[id] = store.Turn{ID: "t-" + id, ExecutionID: id, StartedAt: started.UnixMilli()}
}

type sweepFixture struct {
	*callersFixture
	svc      *fakeNexService
	runs     *fakeRuns
	sweep    *callerSweep
	id, self string
	now      time.Time
}

// newSweepFixture has one caller, whose turns may take 300 seconds, and an engine that is never a real one.
func newSweepFixture(t *testing.T) *sweepFixture {
	f := &sweepFixture{callersFixture: newCallersFixture(t, nil), now: time.UnixMilli(1_800_000_000_000)}
	f.svc = &fakeNexService{lease: store.Lease{ID: "ours"}}
	f.runs = &fakeRuns{rows: map[string]store.Execution{}, turns: map[string]store.Turn{}}
	f.m.sys.service, f.m.sys.store, f.m.sys.turns = f.svc, f.runs, f.runs
	f.m.callerNow = func() time.Time { return f.now }
	f.id, _ = f.create(t, "chat")
	f.self = callerPrincipal(f.m.opts.Config.HostID, f.id)
	f.sweep = &callerSweep{m: f.m, unconfirmed: map[string]bool{}}
	return f
}

func (f *sweepFixture) once() { f.sweep.once(context.Background()) }

// interrupted is the turns that were asked to stop.
func (f *sweepFixture) interrupted() (out []string) {
	f.svc.mu.Lock()
	defer f.svc.mu.Unlock()
	for _, r := range f.svc.interruptReqs {
		out = append(out, r.ExecutionID+" "+r.TurnID)
	}
	return out
}

const long = 301 * time.Second

func TestCallerStopFor(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	at := func(ago time.Duration) int64 { return now.Add(-ago).UnixMilli() }
	c := callerdb.Caller{Spec: callerdb.Spec{MaxTurnSeconds: 300}}
	for _, tc := range []struct {
		name  string
		c     callerdb.Caller
		known bool
		turn  store.Turn
		want  string
	}{
		{"just in time", c, true, store.Turn{ID: "t", StartedAt: at(300 * time.Second)}, ""},
		{"a millisecond more", c, true, store.Turn{ID: "t", StartedAt: at(300*time.Second + time.Millisecond)}, stopTurn},
		{"begun late", c, true, store.Turn{ID: "t", StartedAt: at(time.Second), CreatedAt: at(time.Hour)}, ""},
		{"no time of beginning", c, true, store.Turn{ID: "t", CreatedAt: at(time.Hour)}, stopTurn},
		{"only waiting", c, true, store.Turn{}, ""},
		{"revoked", callerdb.Caller{Spec: c.Spec, RevokedAt: 1}, true, store.Turn{}, stopRevoked},
		{"nobody's", callerdb.Caller{}, false, store.Turn{ID: "t", StartedAt: at(0)}, stopRevoked},
	} {
		assert.Equal(t, tc.want, callerStopFor(tc.c, tc.known, tc.turn, now), tc.name)
	}
}

// Only executions whose principal is one of this host's callers are ever touched.
func TestSweep_OnlyCallers(t *testing.T) {
	f := newSweepFixture(t)
	host, old := f.m.opts.Config.HostID, f.now.Add(-time.Hour)
	for i, p := range []string{"pdx:" + host, "pdx:" + host + "/tab-1", callerPrincipal("elsewhere", f.id), "pdx:" + host + "/callerx:" + f.id,
		f.self + "0", f.self + "/x", "x" + f.self, callerPrincipal(host, ""), ""} {
		f.runs.run(fmt.Sprintf("other-%d", i), p, old)
	}
	forged := f.runs.rows["other-1"]
	forged.Labels = f.id
	f.runs.rows["other-1"] = forged
	f.runs.run("late", f.self, old)
	archived := f.runs.rows["late"]
	archived.ArchivedAt = 1
	f.runs.rows["late"] = archived
	f.runs.run("fresh", f.self, f.now.Add(-time.Second)) // of an execution as old as you like
	f.runs.run("unknown", callerPrincipal(host, otherID), f.now)
	f.once()
	assert.Equal(t, []string{"late t-late"}, f.interrupted())
	assert.Equal(t, []string{"unknown"}, f.svc.TerminateIDs())
	assert.Empty(t, f.svc.ArchiveReqs())
	assert.Equal(t, []string{"chat turn_timeout 200  late"}, auditLines(t, f.m, f.id)[1:])

	err := f.m.stopCallerRun(context.Background(), callerRun{f.runs.rows["other-0"], f.id, store.Turn{}}, "chat", stopRevoked)
	assert.Error(t, err, "whoever asks")
	err = f.m.stopCallerRun(context.Background(), callerRun{f.runs.rows["unknown"], f.id, store.Turn{}}, "chat", stopRevoked)
	assert.Error(t, err)
	assert.Equal(t, []string{"unknown"}, f.svc.TerminateIDs())
}

// The turn is named, so one that began in the meantime is not stopped; that the other is over is no failure.
func TestSweep_TurnOver(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now.Add(-long))
	f.svc.interruptErr = execution.ErrTurnNotLive
	f.once()
	assert.Len(t, f.interrupted(), 1)
	assert.Empty(t, f.svc.TerminateIDs())
	assert.Len(t, auditLines(t, f.m, f.id), 1)
}

func TestSweep_ReadErrors(t *testing.T) {
	boom := errors.New(secretMail)
	for name, spoil := range map[string]func(*sweepFixture){
		"waiting":  func(f *sweepFixture) { f.runs.waitErr = boom },
		"running":  func(f *sweepFixture) { f.runs.turnsErr = boom },
		"rows":     func(f *sweepFixture) { f.runs.getErr = boom },
		"callers":  func(f *sweepFixture) { require.NoError(t, f.m.callers.Close()) },
		"a caller": func(f *sweepFixture) { f.runs.reading = func() { f.m.callers.Close() } },
	} {
		f := newSweepFixture(t)
		f.runs.run("e", f.self, f.now.Add(-long))
		f.runs.run("unknown", callerPrincipal(f.m.opts.Config.HostID, otherID), f.now)
		spoil(f)
		f.once()
		assert.Empty(t, f.svc.Calls(), name)
		assert.Contains(t, f.logs.String(), "failed", name)
		assert.NotContains(t, f.logs.String(), secretMail, name)
	}
}

// A turn that does not stop is interrupted again and again. Its execution is never ended, which might hit the next turn.
func TestSweep_Retries(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now.Add(-long))
	f.svc.interruptErr = errors.New("unconfirmed")
	for range 5 {
		f.once()
	}
	assert.Len(t, f.interrupted(), 5)
	want := []string{"chat turn_timeout_unconfirmed 504  e"}
	assert.Equal(t, want, auditLines(t, f.m, f.id)[1:], "once")
	f.runs.turns["e"] = store.Turn{ID: "t2", ExecutionID: "e", StartedAt: f.now.Add(-long).UnixMilli()}
	f.once()
	f.once()
	want = append(want, want[0])
	assert.Equal(t, want, auditLines(t, f.m, f.id)[1:], "once more for the next turn")
	f.svc.interruptErr = nil
	f.once()
	assert.Empty(t, f.svc.TerminateIDs())
	assert.Equal(t, append(want, "chat turn_timeout 200  e"), auditLines(t, f.m, f.id)[1:])
}

// The audit cannot be written at first.
func TestSweep_UnconfirmedIsWrittenLater(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now.Add(-long))
	f.svc.interruptErr = execution.ErrInterruptUnconfirmed
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec("ALTER TABLE audit RENAME TO gone")
	require.NoError(t, err)
	f.once()
	_, err = db.Exec("ALTER TABLE gone RENAME TO audit")
	require.NoError(t, err)
	f.once()
	f.once()
	assert.Equal(t, []string{"chat turn_timeout_unconfirmed 504  e"}, auditLines(t, f.m, f.id)[1:])
}

// Nothing was asked of the turn: that is not in the audit.
func TestSweep_NoLease(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now.Add(-long))
	f.svc.acquireErr = errors.New("busy")
	f.once()
	f.svc.acquireErr, f.svc.interruptErr = nil, store.ErrLeaseMismatch
	f.once()
	assert.Len(t, f.interrupted(), 1)
	assert.Len(t, auditLines(t, f.m, f.id), 1)
}

// Turns that cannot be stopped still count: the caller gets no more of them in the meantime.
func TestSweep_UnstoppableStillCounts(t *testing.T) {
	f := newSweepFixture(t)
	for _, id := range []string{"e1", "e2"} { // as many as it may have at once
		f.runs.run(id, f.self, f.now.Add(-long))
	}
	f.svc.interruptErr = execution.ErrInterruptUnconfirmed
	f.once()
	f.once()
	require.Len(t, f.interrupted(), 4)
	g := &gatewayFixture{callersFixture: f.callersFixture, id: f.id, self: f.self}
	rec := g.send("POST", "/v1/executions", g.turnBody(t))
	assert.Equal(t, 429, rec.Code)
	assert.Equal(t, "caller_busy", errorOf(rec))
}

// One that cannot be read in time, or that a revocation is at, does not keep the sweep from those after it.
func TestSweep_PassesOver(t *testing.T) {
	f := newSweepFixture(t)
	f.m.engineOpTimeout = 300 * time.Millisecond
	for _, id := range []string{"a", "b", "c"} {
		f.runs.run(id, f.self, f.now.Add(-long))
	}
	f.runs.slow = "a"
	unlock, err := f.m.lockCaller(context.Background(), "b")
	require.NoError(t, err)
	defer unlock()
	swept := make(chan struct{})
	go func() { defer close(swept); f.once() }()
	select {
	case <-swept:
	case <-time.After(20 * time.Second):
		t.Fatal("the sweep waits")
	}
	assert.Equal(t, []string{"c t-c"}, f.interrupted())
}

// A caller that is made while the sweep looks is one.
func TestSweep_NewCaller(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.reading = func() {
		f.runs.reading = nil
		id, _ := f.create(t, "new")
		f.runs.run("e", callerPrincipal(f.m.opts.Config.HostID, id), f.now)
	}
	f.once()
	assert.Contains(t, f.runs.rows, "e")
	assert.Empty(t, f.svc.Calls())
}

// The daemon stops while the sweep takes the lease.
func TestSweep_StoppedBeforeTheCall(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now.Add(-long))
	ctx, cancel := context.WithCancel(context.Background())
	f.svc.onRecord = func(string) { cancel() }
	f.sweep.once(ctx)
	assert.Equal(t, []string{"acquire", "release"}, f.svc.Calls())
}

// So does a revocation, and one that comes later does nothing. The sweep goes on with it after the restart.
func TestRevoke_DaemonStops(t *testing.T) {
	f := newSweepFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	f.sweep.ctx, f.sweep.cancel, f.sweep.done = ctx, cancel, make(chan struct{})
	close(f.sweep.done)
	f.m.sweep = f.sweep
	f.runs.run("e", f.self, f.now)
	f.svc.onRecord = func(string) { cancel() }
	assert.Contains(t, f.revoke(t), `"stopped":[],"failed":["e"]`)
	assert.Equal(t, []string{"acquire", "release"}, f.svc.Calls())
	assert.Contains(t, f.revoke(t), `"stopped":[]`)
	assert.Len(t, f.svc.Calls(), 2)
}

// The App has the lease: it is taken over, and ours is given back. If it cannot be taken over, the turn is stopped with it all the same.
func TestSweep_AppHoldsLease(t *testing.T) {
	for _, borrowed := range []bool{false, true} {
		f := newSweepFixture(t)
		f.runs.run("e", f.self, f.now.Add(-long))
		tab := store.Lease{ID: "theirs", PrincipalID: "pdx:" + f.m.opts.Config.HostID + "/tab-1", ExpiresAt: nowMs() + 60_000}
		row := f.runs.rows["e"]
		row.LeaseID, row.LeasePrincipalID, row.LeaseExpiresAt = tab.ID, tab.PrincipalID, tab.ExpiresAt
		f.runs.rows["e"] = row
		f.svc.enforceLease = true
		f.svc.setHeldLease(tab)
		want := execution.InterruptRequest{ExecutionID: "e", TurnID: "t-e", LeaseID: "ours", PrincipalID: f.m.internalPrincipal()}
		if borrowed {
			f.svc.releaseErr = errors.New("no")
			want.LeaseID, want.PrincipalID = tab.ID, tab.PrincipalID
		}
		f.once()
		assert.Equal(t, []execution.InterruptRequest{want}, f.svc.interruptReqs)
		ours := slices.Contains(f.svc.releases, releaseCall{"e", "ours", f.m.internalPrincipal()})
		assert.Equal(t, !borrowed, ours)
		assert.Len(t, auditLines(t, f.m, f.id), 2)
	}
}

// Some that cannot be stopped do not keep the sweep from the rest.
func TestSweep_Fair(t *testing.T) {
	f := newSweepFixture(t)
	for i := range callerStopMax + 5 {
		f.runs.run(fmt.Sprintf("e%02d", i), f.self, f.now.Add(-long))
	}
	f.svc.interruptErr = errors.New("unconfirmed")
	f.once()
	assert.Len(t, f.interrupted(), callerStopMax)
	f.once()
	got := f.interrupted()
	require.Len(t, got, 2*callerStopMax)
	assert.Equal(t, "e20 t-e20", got[callerStopMax])
	assert.Equal(t, "e00 t-e00", got[callerStopMax+5], "and round again")
}

func TestSweep_Lifecycle(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e1", f.self, f.now.Add(-long))
	f.runs.run("e2", f.self, f.now.Add(-long))
	f.svc.interruptGate = make(chan struct{})
	in := make(chan struct{}, 2)
	f.svc.onRecord = func(name string) {
		if name == "interrupt" {
			in <- struct{}{}
		}
	}
	f.m.startCallerSweep(context.Background())
	<-in
	stopped := make(chan struct{})
	go func() { defer close(stopped); f.m.stopCallerSweep(context.Background()) }()
	select {
	case <-stopped:
		t.Error("did not wait for the one under way")
	case <-time.After(50 * time.Millisecond): // passes however slow the host is
	}
	f.m.sweep.cancel() // it has been by now, or is the same
	close(f.svc.interruptGate)
	<-stopped
	assert.Equal(t, []string{"e1 t-e1"}, f.interrupted(), "nothing new is begun")
}

func (f *sweepFixture) revoke(t *testing.T) string {
	t.Helper()
	rec := f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "")
	require.Equal(t, 200, rec.Code)
	return rec.Body.String()
}

// What runs is ended, and what would run with the next message; what only rests is left, and so is everybody else's.
func TestRevoke_Stops(t *testing.T) {
	f := newSweepFixture(t)
	other, _ := f.create(t, "other")
	f.runs.run("running", f.self, f.now)
	f.runs.run("others", callerPrincipal(f.m.opts.Config.HostID, other), f.now)
	f.runs.run("admins", "pdx:"+f.m.opts.Config.HostID+"/tab-1", f.now)
	f.runs.rows["rests"] = store.Execution{ID: "rests", PrincipalID: f.self, State: store.StateIdle}
	f.runs.rows["queued"] = store.Execution{ID: "queued", PrincipalID: f.self, State: store.StateQueued}
	f.runs.rows["waits"] = store.Execution{ID: "waits", PrincipalID: f.self, State: store.StateIdle}
	f.runs.waiting = []string{"queued", "waits"}
	assert.JSONEq(t, `{"revoked":true,"stopped":["queued","running","waits"],"failed":[],"pending":false,"engine":true}`, f.revoke(t))
	assert.ElementsMatch(t, []string{"queued", "running", "waits"}, f.svc.TerminateIDs())
	assert.Empty(t, f.interrupted())
	assert.Empty(t, f.svc.ArchiveReqs())
	assert.ElementsMatch(t, []string{"chat caller_create 201 ", "chat caller_revoke 200 ", "chat revoked 200  queued", "chat revoked 200  running", "chat revoked 200  waits"},
		auditLines(t, f.m, f.id))
}

// What the revocation could not stop, the sweep does, and so does asking again. That includes a turn that only waits.
func TestRevoke_Failed(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.rows["waits"] = store.Execution{ID: "waits", PrincipalID: f.self, State: store.StateIdle}
	f.runs.waiting = []string{"waits"}
	f.once()
	assert.Empty(t, f.svc.Calls(), "not revoked yet")
	f.svc.terminateErr = errors.New(secretMail)
	assert.JSONEq(t, `{"revoked":true,"stopped":[],"failed":["waits"],"pending":false,"engine":true}`, f.revoke(t))
	f.svc.terminateErr = nil
	f.once()
	assert.JSONEq(t, `{"revoked":false,"stopped":["waits"],"failed":[],"pending":false,"engine":true}`, f.revoke(t))
	assert.Len(t, f.svc.TerminateIDs(), 3)
	assert.NotContains(t, f.logs.String(), secretMail)

	f.svc.terminateErr = errors.New("over")
	f.runs.rows["waits"] = store.Execution{ID: "waits", PrincipalID: f.self, State: store.StateTerminated}
	before := auditLines(t, f.m, f.id)
	assert.Contains(t, f.revoke(t), `"failed":[]`, "somebody else ended it")
	assert.Equal(t, before, auditLines(t, f.m, f.id))
	f.runs.turnsErr = errors.New("x")
	assert.Contains(t, f.revoke(t), `"pending":true`, "what runs cannot be read")
}

// The sweep is ending the execution already: the revocation waits for that, and does not do it again.
func TestRevoke_RacesSweep(t *testing.T) {
	f := newSweepFixture(t)
	f.runs.run("e", f.self, f.now)
	_, err := f.m.callers.Revoke(f.id)
	require.NoError(t, err)
	in, gate := make(chan struct{}, 2), make(chan struct{})
	f.svc.onTerminate = func(execution.TerminateRequest) {
		in <- struct{}{}
		<-gate
		f.runs.mu.Lock()
		defer f.runs.mu.Unlock()
		f.runs.rows["e"] = store.Execution{ID: "e", PrincipalID: f.self, State: store.StateTerminated}
	}
	swept, revoked := make(chan struct{}), make(chan string, 1)
	go func() { defer close(swept); f.once() }()
	<-in
	go func() { revoked <- f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Body.String() }()
	select {
	case <-in:
		t.Error("both at once")
	case <-time.After(100 * time.Millisecond): // passes however slow the host is
	}
	close(gate)
	<-swept
	assert.JSONEq(t, `{"revoked":false,"stopped":["e"],"failed":[],"pending":false,"engine":true}`, <-revoked)
	assert.Equal(t, []string{"e"}, f.svc.TerminateIDs())
}

// It answers in time, whatever the engine does, and whoever has the database of the audit.
func TestRevoke_EngineHangs(t *testing.T) {
	f := newSweepFixture(t)
	f.m.callerRevokeWait = 100 * time.Millisecond
	f.runs.run("e", f.self, f.now)
	f.svc.terminateGate = make(chan struct{})
	defer close(f.svc.terminateGate)
	assert.JSONEq(t, `{"revoked":true,"stopped":[],"failed":["e"],"pending":false,"engine":true}`, f.revoke(t))

	f = newSweepFixture(t)
	f.runs.run("e", f.self, f.now)
	release := holdAudits(t, f.m)
	answered := make(chan string, 1)
	go func() { answered <- f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Body.String() }()
	select {
	case got := <-answered:
		assert.Contains(t, got, `"stopped":["e"]`)
	case <-time.After(20 * time.Second):
		t.Fatal("waits for the audit")
	}
	for f.m.auditSoon(func(callerdb.Entry) error { return nil }, callerdb.Entry{}) { // refusals, say
	}
	f.runs.run("e2", f.self, f.now)
	assert.Contains(t, f.revoke(t), `"e2"`)
	release()
	assert.Subset(t, auditLines(t, f.m, f.id), []string{"chat revoked 200  e", "chat revoked 200  e2"})
}

// An execution that is being made when its caller is revoked is there, and ended, when the revocation is answered.
func TestRevoke_RacesCreate(t *testing.T) {
	f := newSweepFixture(t)
	in, gate := make(chan struct{}), make(chan struct{})
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(in)
		<-gate
		f.runs.run("made", f.self, f.now)
		answerWith(200, `{"id":"`+rowMine+`","state":"running"}`)(w, nil)
	})
	g := &gatewayFixture{callersFixture: f.callersFixture, id: f.id, self: f.self}
	f.m.delegateTimeout = 20 * time.Second
	made := make(chan *httptest.ResponseRecorder, 1)
	body := g.turnBody(t)
	go func() { made <- g.send("POST", "/v1/executions", body) }()
	<-in
	revoked := make(chan string, 1)
	go func() {
		revoked <- f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Body.String()
	}()
	waitFor(t, "the revocation to be written", func() bool {
		c, err := f.m.callers.Get(f.id)
		return err == nil && c.RevokedAt != 0
	})
	assert.Empty(t, f.svc.TerminateIDs())
	close(gate)
	assert.Equal(t, 200, answerOf(t, made).Code)
	assert.JSONEq(t, `{"revoked":true,"stopped":["made"],"failed":[],"pending":false,"engine":true}`, <-revoked)
	assert.Equal(t, 401, g.send("POST", "/v1/executions", body).Code)
}

// One that is still being made when the wait is over is said to be possible, and the sweep ends it.
func TestRevoke_LockTimeout(t *testing.T) {
	f := newSweepFixture(t)
	f.m.callerRevokeWait = 100 * time.Millisecond
	unlock, err := f.m.lockCaller(context.Background(), f.id)
	require.NoError(t, err)
	f.runs.run("seen", f.self, f.now)
	got := f.revoke(t)
	assert.JSONEq(t, `{"revoked":true,"stopped":["seen"],"failed":[],"pending":true,"engine":true}`, got)
	f.runs.turns = map[string]store.Turn{}
	f.runs.run("made", f.self, f.now)
	unlock()
	f.once()
	assert.Equal(t, "made", strings.Join(f.svc.TerminateIDs()[1:], " "))
}

// Once an hour, whether or not it works.
func TestSweep_Prunes(t *testing.T) {
	f := newSweepFixture(t)
	begun := f.now
	entry := func(at time.Time) {
		require.NoError(t, f.m.callers.Record(callerdb.Entry{CallerID: f.id, CallerName: "chat", Action: "create", At: at}))
	}
	entry(begun.Add(-callerAuditKept - time.Millisecond))
	entry(begun.Add(-callerAuditKept))
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 2)
	f.now = begun.Add(callerPruneEvery - time.Millisecond)
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 2)
	f.now = begun.Add(callerPruneEvery)
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 1)
}

// One batch at a sweep, and on with the next one.
func TestSweep_PrunesInBatches(t *testing.T) {
	f := newSweepFixture(t)
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
		INSERT INTO audit (at, caller_id, caller_name, action, execution_id, status, code, turn) SELECT 1, ?, '', 'old', '', 0, '', 0 FROM n`, f.id)
	require.NoError(t, err)
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 501)
	stopped, cancel := context.WithCancel(context.Background())
	cancel()
	f.sweep.prune(stopped)
	_, err = db.Exec("ALTER TABLE audit RENAME TO gone")
	require.NoError(t, err)
	f.sweep.prune(context.Background())
	_, err = db.Exec("ALTER TABLE gone RENAME TO audit")
	require.NoError(t, err)
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 501, "neither when the daemon stops nor at once after a failure")
	f.now = f.now.Add(callerPruneAgain)
	f.sweep.prune(context.Background())
	assert.Len(t, auditLines(t, f.m, f.id), 1)
}
