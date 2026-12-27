package teammod

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

const memStart = "Sun Sep 13 15:22:36 2026" // the start time the fixture registry shows for every process

// memberTeam makes sid-1 lead a team with one live member sid-m1 (ref _mem001, pid 42) whose mod said hello at ver
// ("" = no hello). It returns the member row.
func (f *fixture) memberTeam(ver string) memberRow {
	f.t.Helper()
	f.approveLead(uid(1))
	row := newMember("op-m1", uid(1), "sid-m1", "_mem001", f.clock.Load())
	row.ProcStart, row.PaneID = memStart, "%2"
	if err := f.m.store.InsertMember(row); err != nil {
		f.t.Fatal(err)
	}
	f.liveMember("sid-m1", "_mem001", "one", "self/w-one", "tm-1")
	f.origins.setInbox("sid-m1", "/tmp/m1.sock") // a local session the registry has an inbox for: its notices to the lead go from it
	if ver != "" {
		if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: "sid-m1", ModVersion: ver, Agent: "cc"}); code != http.StatusOK {
			f.t.Fatalf("hello: %d %s", code, body)
		}
	}
	return row
}

func (f *fixture) createRelay(id, inbox, target string) (int, team.RelayOp, team.APIError) {
	f.t.Helper()
	code, body := f.do(http.MethodPost, "/api/team/relays", team.RelayCreateRequest{ID: id, OriginInbox: inbox, Target: target})
	var resp team.RelayCreateResponse
	var ae team.APIError
	if code == http.StatusOK || code == http.StatusCreated {
		if err := json.Unmarshal(body, &resp); err != nil {
			f.t.Fatal(err)
		}
	} else {
		ae = decodeErr(f.t, body)
	}
	return code, resp.Op, ae
}

func TestRelayCreate_Checks(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	for _, c := range []struct {
		name, id, inbox, target, code string
		status                        int
	}{
		{"id not a UUID", "nope", "/tmp/10.sock", "_mem001", team.ErrBadRequest, 400},
		{"unknown inbox", rid(10), "/tmp/nobody.sock", "_mem001", team.ErrOriginUnknown, 400},
		{"not a lead", rid(11), "/tmp/20.sock", "_mem001", team.ErrNotLead, 409},
		{"not a member", rid(12), "/tmp/10.sock", "_ffffff", team.ErrNotYourMember, 409},
	} {
		if code, _, ae := f.createRelay(c.id, c.inbox, c.target); code != c.status || ae.Error != c.code {
			t.Errorf("%s: %d %+v, want %d %s", c.name, code, ae, c.status, c.code)
		}
	}
	// a member the registry no longer lists
	f.origins.mu.Lock()
	f.origins.hidden = map[string]bool{"sid-m1": true}
	f.origins.mu.Unlock()
	if code, _, ae := f.createRelay(rid(13), "/tmp/10.sock", "_mem001"); code != 404 || ae.Error != team.ErrUnknownSession {
		t.Errorf("not running: %d %+v", code, ae)
	}
	if n := countRelayOps(t, f); n != 0 {
		t.Fatalf("a refused create left %d ops", n)
	}
}

func countRelayOps(t *testing.T, f *fixture) int {
	t.Helper()
	var n int
	if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM relay_ops`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Mutation gate: drop the version comparison → the version-1 case red; drop the presence check → the no-hello case red.
func TestRelayCreate_NeedsAProtocol2Mod(t *testing.T) {
	for _, ver := range []string{"", "1", "x"} {
		f := newFixture(t)
		f.memberTeam(ver)
		code, _, ae := f.createRelay(rid(20), "/tmp/10.sock", "_mem001")
		if code != 409 || ae.Error != team.ErrRelayUnsupported || !strings.Contains(ae.Detail, "_mem001 沒有載入 Purdex mod") {
			t.Errorf("mod %q: %d %+v", ver, code, ae)
		}
		if n := countRelayOps(t, f); n != 0 {
			t.Errorf("mod %q: %d ops", ver, n)
		}
	}
}

func TestRelayCreate_OpensARequestedOpBoundToTheMember(t *testing.T) {
	f := newFixture(t)
	mr := f.memberTeam("2")
	code, op, ae := f.createRelay(rid(30), "/tmp/10.sock", "_mem001")
	if code != 201 {
		t.Fatalf("create: %d %+v", code, ae)
	}
	if op.ID != rid(30) || op.Kind != team.RelayKindMember || op.State != team.RelayRequested || op.SessionID != "sid-m1" || op.Ref != "_mem001" ||
		op.TeamID != uid(1) || op.RequestID != "" || op.PID != mr.PID || op.PaneID != "%2" || op.ProcStart != memStart {
		t.Fatalf("op = %+v", op)
	}
	if got := f.op(rid(30)); got.State != team.RelayRequested || got.ProcStart != memStart {
		t.Fatalf("stored = %+v", got)
	}
	// the replay: the same id for the same member is the same op (200); for another target, id_conflict
	if code, again, _ := f.createRelay(rid(30), "/tmp/10.sock", "_mem001"); code != 200 || again.ID != op.ID {
		t.Fatalf("replay: %d %+v", code, again)
	}
	if code, _, ae := f.createRelay(rid(30), "/tmp/10.sock", "_ffffff"); code != 409 || ae.Error != team.ErrIDConflict {
		t.Fatalf("same id, other target: %d %+v", code, ae)
	}
	// a second id while one is open: relay_open with the open op
	if code, _, ae := f.createRelay(rid(31), "/tmp/10.sock", "_mem001"); code != 409 || ae.Error != team.ErrRelayOpen || ae.Op == nil || ae.Op.ID != rid(30) {
		t.Fatalf("second op: %d %+v", code, ae)
	}
}

// c933b0-129 ①: a relay that has cleared moved the member's row to the new session, whose seed turn is still running
// (the op is not done). `pdx relay <old ref>` resolves to that new session, which has no op of its own: it must be refused
// with the predecessor's op, not open a second relay of the same member mid-seed (Aigora, 2026-10-11 16:33).
// Mutation: drop the predecessor check → the 409 case is red.
func TestRelayCreate_AClearedPredecessorBlocksTheSuccessor(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	f.origins.cleared = map[string]int{"sid-new": 42}
	if code, _, ae := f.createRelay(rid(70), "/tmp/10.sock", "_mem001"); code != 201 {
		t.Fatalf("first op: %d %+v", code, ae)
	}
	if _, err := f.m.store.db.Exec(`UPDATE relay_ops SET state = 'written' WHERE id = ?`, rid(70)); err != nil {
		t.Fatal(err)
	}
	if code, _, ae := f.report(rid(70), team.RelayReportRequest{State: team.RelayCleared, NewSessionID: "sid-new"}); code != 200 {
		t.Fatalf("cleared: %d %+v", code, ae)
	}
	f.liveMember("sid-new", ipeers.RefID("sid-new"), "new", "self/w-new", "tm-2")
	if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: "sid-new", ModVersion: "2", Agent: "cc"}); code != http.StatusOK {
		t.Fatalf("hello: %d %s", code, body)
	}

	code, _, ae := f.createRelay(rid(71), "/tmp/10.sock", "_mem001") // the OLD ref: it reaches the successor through the lineage
	if code != 409 || ae.Error != team.ErrRelayOpen || ae.Op == nil || ae.Op.ID != rid(70) || ae.Op.State != team.RelayCleared {
		t.Fatalf("while the predecessor's op is cleared: %d %+v, want 409 relay_open with op %s", code, ae, rid(70))
	}
	if n := countRelayOps(t, f); n != 1 {
		t.Fatalf("the refused create left %d ops, want 1", n)
	}
	// the same id again is not a replay of the refused one: it is refused the same way (nothing was opened under it)
	if code, _, ae := f.createRelay(rid(71), "/tmp/10.sock", "_mem001"); code != 409 || ae.Error != team.ErrRelayOpen {
		t.Fatalf("again: %d %+v", code, ae)
	}

	if _, err := f.m.store.db.Exec(`UPDATE relay_ops SET state = 'done' WHERE id = ?`, rid(70)); err != nil {
		t.Fatal(err)
	}
	if code, op, ae := f.createRelay(rid(72), "/tmp/10.sock", "_mem001"); code != 201 || op.SessionID != "sid-new" {
		t.Fatalf("once the predecessor is done: %d %+v %+v, want a new op on sid-new", code, op, ae)
	}
}

// codex R1 (P2): the predecessor lookup runs under createMu on every member relay; it must use an index, not scan the
// ever-growing relay_ops history. Mutation: drop relay_ops_new_session_open → the plan says SCAN → red.
func TestOpenRelayOpByNewSession_UsesAnIndex(t *testing.T) {
	f := newFixture(t)
	rows, err := f.m.store.db.Query(`EXPLAIN QUERY PLAN SELECT `+relayCols+` FROM relay_ops
		WHERE new_session_id = ? AND state NOT IN ('done', 'failed', 'cancelled') ORDER BY created_at, id LIMIT 1`, "sid-x")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if got := strings.Join(plan, " | "); !strings.Contains(got, "relay_ops_new_session_open") {
		t.Fatalf("the lookup does not use relay_ops_new_session_open: %s", got)
	}
}

func TestRelayCreate_SendsTheControlMessageFromTheLeadsInbox(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	f.createRelay(rid(40), "/tmp/10.sock", "_mem001")
	waitFor(t, func() bool { return len(f.sender.calls()) == 1 })
	alias, _ := f.m.selfHost()
	c := f.sender.calls()[0]
	if c.To != alias+"/_mem001" || c.Text != "[pdx-relay:control] op="+rid(40) || c.OriginInbox != "/tmp/10.sock" {
		t.Fatalf("control = %+v", c)
	}
}

// The sender is the team's CURRENT lead, and nothing is sent for an op that is no longer requested.
func TestSendMemberControl_FromTheCurrentLeadAndOnlyWhileRequested(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	_, op, _ := f.createRelay(rid(41), "/tmp/10.sock", "_mem001")
	waitFor(t, func() bool { return len(f.sender.calls()) == 1 })
	if _, err := f.m.store.db.Exec(`UPDATE teams SET lead_session_id = 'sid-2' WHERE id = ?`, uid(1)); err != nil { // the lead relayed
		t.Fatal(err)
	}
	f.m.sendMemberControl(op)
	if c := f.sender.calls(); len(c) != 2 || c[1].OriginInbox != "/tmp/20.sock" {
		t.Fatalf("after the lead changed: %+v", c)
	}
	if _, err := f.m.store.db.Exec(`UPDATE relay_ops SET state = 'claimed' WHERE id = ?`, op.ID); err != nil {
		t.Fatal(err)
	}
	f.m.sendMemberControl(op)
	if n := len(f.sender.calls()); n != 2 {
		t.Fatalf("a claimed op was sent a control: %d sends", n)
	}
}

// The core of the PR. A release between the create's checks and its transaction wins: the create answers
// not_your_member and no op exists. The other order: the op first, so the release finds it and refuses.
// Mutation gate: confirm membership outside the insert's transaction (drop the SELECT in CreateMemberRelayOp) → the
// first half goes red (an op is inserted for a released member).
func TestRelayCreate_RacesReleaseOneWins(t *testing.T) {
	f := newFixture(t)
	mr := f.memberTeam("2")
	released := false
	f.m.beforeMemberRelayInsert = func(row memberRow) {
		ok, err := f.m.store.ReleaseMember(row.SpawnOp, row.SessionID, f.clock.Load())
		if err != nil {
			t.Error(err)
		}
		released = ok
	}
	code, _, ae := f.createRelay(rid(50), "/tmp/10.sock", "_mem001")
	if !released || code != 409 || ae.Error != team.ErrNotYourMember {
		t.Fatalf("release first: released=%v, create %d %+v", released, code, ae)
	}
	if n := countRelayOps(t, f); n != 0 {
		t.Fatalf("an op was inserted for a released member: %d", n)
	}
	// the reverse: a fresh active member, the op first
	f2 := newFixture(t)
	mr = f2.memberTeam("2")
	if code, _, ae := f2.createRelay(rid(51), "/tmp/10.sock", "_mem001"); code != 201 {
		t.Fatalf("create: %d %+v", code, ae)
	}
	if ok, err := f2.m.store.ReleaseMember(mr.SpawnOp, mr.SessionID, f2.clock.Load()); err != nil || ok {
		t.Fatalf("a release over an open op: released=%v err=%v, want refused", ok, err)
	}
}

// Fault injection: a failure after the op's insert (the store's seam) leaves no op. A create that succeeds is committed.
// Mutation gate: insert outside the transaction → the op survives the failure (red).
func TestCreateMemberRelayOp_AFailureRollsEverythingBack(t *testing.T) {
	f := newFixture(t)
	mr := f.memberTeam("2")
	op := team.RelayOp{ID: rid(60), Kind: team.RelayKindMember, HostID: "h:1", SessionID: mr.SessionID, Ref: mr.Ref, TeamID: uid(1),
		State: team.RelayRequested, HandoffPath: "/p", CreatedAt: 1, UpdatedAt: 1}
	boom := errors.New("boom")
	f.m.store.afterMemberOpInsert = func() error { return boom }
	_, err := f.m.store.CreateMemberRelayOp(op)
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v", err)
	}
	if n := countRelayOps(t, f); n != 0 {
		t.Fatalf("a failed create left %d ops", n)
	}
	f.m.store.afterMemberOpInsert = nil
	got, err := f.m.store.CreateMemberRelayOp(op)
	if err != nil || got.ID != op.ID || f.op(op.ID).State != team.RelayRequested {
		t.Fatalf("without the failure: %+v err=%v", got, err)
	}
}

// gateFixture: a member team (sid-m1) with the pool at pool, unattended and the quota rule as given. Nothing reads the pool or the
// rule any more on a member relay; the fixture stays for the tests that prove it.
func gateFixture(t *testing.T, unattended, rule bool, pool int) *fixture {
	t.Helper()
	f := newFixture(t)
	f.memberTeam("2")
	f.setPool("sid-1", pool)
	f.setQuota("sid-1", 5)
	f.unatt.set(unattended)
	f.qrule.set(rule, nil)
	return f
}

func (f *fixture) rowCount(kind string) int {
	f.t.Helper()
	var n int
	f.m.store.db.QueryRow(`SELECT COUNT(*) FROM approval_requests WHERE kind = ?`, kind).Scan(&n)
	return n
}

// Replay of the same id and member is 200 with the same op; another member is id_conflict. The replay opens nothing new.
func TestRelayCreate_ReplayInEveryState(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	_, op, _ := f.createRelay(rid(320), "/tmp/10.sock", "_mem001")
	code, again, _ := f.createRelay(rid(320), "/tmp/10.sock", "_mem001")
	if code != 200 || again.ID != op.ID || again.State != op.State || countRelayOps(t, f) != 1 {
		t.Fatalf("replay: %d %+v, %d ops", code, again, countRelayOps(t, f))
	}
	if code, _, ae := f.createRelay(rid(320), "/tmp/10.sock", "_ffffff"); code != 409 || ae.Error != team.ErrIDConflict {
		t.Fatalf("other member: %d %+v", code, ae)
	}
}

// pid + proc_start is the identity (P6-2a attacker #1). Mutation gate: drop the proc_start comparison → red.
func TestCleared_MemberOpBindsToItsProcStart(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	f.origins.cleared = map[string]int{"sid-new": 42}
	f.createRelay(rid(70), "/tmp/10.sock", "_mem001")
	set := func(start string) {
		t.Helper()
		if _, err := f.m.store.db.Exec(`UPDATE relay_ops SET state = 'written', proc_start = ? WHERE id = ?`, start, rid(70)); err != nil {
			t.Fatal(err)
		}
	}
	set("Mon Jan  1 00:00:00 2001") // the pid matches (42) but the process is another one
	if code, _, ae := f.report(rid(70), team.RelayReportRequest{State: team.RelayCleared, NewSessionID: "sid-new"}); code != 400 || !strings.Contains(ae.Detail, "started at") {
		t.Fatalf("reused pid: %d %+v", code, ae)
	}
	set(memStart)
	if code, _, ae := f.report(rid(70), team.RelayReportRequest{State: team.RelayCleared, NewSessionID: "sid-new"}); code != 200 {
		t.Fatalf("same process: %d %+v", code, ae)
	}
}

func TestRelayBegin_RecordsProcStartAndTheApprovalFallbackBindsIt(t *testing.T) {
	f := newFixture(t)
	out := f.begin("sid-1")
	if out.Op.ProcStart != memStart {
		t.Fatalf("begin op proc_start = %q", out.Op.ProcStart)
	}
	f.decide(out.RequestID, "approve")
	// an op from before pid/proc_start: bound through its approval row's origin, whose start differs from the target's
	f.m.store.db.Exec(`UPDATE relay_ops SET pid = 0, proc_start = '' WHERE id = ?`, out.Op.ID)
	row, _, _ := f.m.store.Get(out.RequestID)
	row.Origin.ProcStart = "Mon Jan  1 00:00:00 2001"
	raw, _ := json.Marshal(row.Origin)
	f.m.store.db.Exec(`UPDATE approval_requests SET origin_json = ? WHERE id = ?`, string(raw), out.RequestID)
	f.origins.cleared = map[string]int{"sid-new": 10}
	if code, _, ae := f.report(out.Op.ID, team.RelayReportRequest{State: team.RelayCleared, NewSessionID: "sid-new"}); code != 400 || !strings.Contains(ae.Detail, "started at") {
		t.Fatalf("fallback proc_start: %d %+v", code, ae)
	}
}

// A relay moves the member's row to its new session; a row released and adopted again later is another incarnation and
// must not pass for the original request. Mutation gate: drop the created-at comparison → the last case answers 200.
func TestRelayCreate_ReplayIsTheSameRowIncarnation(t *testing.T) {
	f := newFixture(t)
	mr := f.memberTeam("2")
	f.createRelay(rid(80), "/tmp/10.sock", "_mem001")
	// the row moved to a new session by the relay, and the lead asks again with the same id
	f.m.store.db.Exec(`UPDATE team_members SET session_id = 'sid-m1b' WHERE spawn_op = ?`, mr.SpawnOp)
	f.m.store.db.Exec(`UPDATE relay_ops SET new_session_id = 'sid-m1b', state = 'done' WHERE id = ?`, rid(80))
	f.liveMember("sid-m1b", "_mem001", "one", "self/w-one", "tm-1")
	if code, _, ae := f.createRelay(rid(80), "/tmp/10.sock", "_mem001"); code != 200 {
		t.Fatalf("replay after the relay moved the row: %d %+v", code, ae)
	}
	// the same session leaves and is adopted again: a younger row, so the id is not its request
	f.m.store.db.Exec(`UPDATE team_members SET state = 'released' WHERE spawn_op = ?`, mr.SpawnOp)
	again := newMember("op-m2", uid(1), "sid-m1b", "_mem001", f.clock.Load()+5000)
	again.ProcStart = memStart
	if err := f.m.store.InsertMember(again); err != nil {
		t.Fatal(err)
	}
	if code, _, ae := f.createRelay(rid(80), "/tmp/10.sock", "_mem001"); code != 409 || ae.Error != team.ErrIDConflict {
		t.Fatalf("replay by a re-adopted row: %d %+v", code, ae)
	}
}

// An op written before proc_start (pid set, start empty) is bound through its approval row's origin.
func TestCleared_OpWithAPIDButNoStartTakesItFromTheApprovalRow(t *testing.T) {
	f := newFixture(t)
	out := f.begin("sid-1") // pid 10
	f.decide(out.RequestID, "approve")
	f.m.store.db.Exec(`UPDATE relay_ops SET proc_start = '' WHERE id = ?`, out.Op.ID)
	row, _, _ := f.m.store.Get(out.RequestID)
	row.Origin.ProcStart = "Mon Jan  1 00:00:00 2001"
	raw, _ := json.Marshal(row.Origin)
	f.m.store.db.Exec(`UPDATE approval_requests SET origin_json = ? WHERE id = ?`, string(raw), out.RequestID)
	f.origins.cleared = map[string]int{"sid-new": 10}
	if code, _, ae := f.report(out.Op.ID, team.RelayReportRequest{State: team.RelayCleared, NewSessionID: "sid-new"}); code != 400 || !strings.Contains(ae.Detail, "started at") {
		t.Fatalf("pid set, start empty: %d %+v", code, ae)
	}
}
