package teammod

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/team"
)

// fakeUnattended is the host config's unattended switch in these tests.
type fakeUnattended struct {
	mu    sync.Mutex
	on    bool
	err   error
	since int64 // the Since the switch reports; 0 = 1
}

func (f *fakeUnattended) setSince(v int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.since = v
}

func (f *fakeUnattended) sinceLocked() int64 {
	if f.since == 0 {
		return 1
	}
	return f.since
}

func (f *fakeUnattended) Unattended() (team.UnattendedState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return team.UnattendedState{}, f.err
	}
	return team.UnattendedState{On: f.on, Since: f.sinceLocked()}, nil
}

func (f *fakeUnattended) SetUnattended(on bool, by team.Client, now int64) (team.UnattendedState, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	changed := f.on != on
	f.on = on
	return team.UnattendedState{On: on, Since: f.sinceLocked(), ChangedAt: now, ChangedBy: &by}, changed, nil
}

func (f *fakeUnattended) set(on bool) { _, _, _ = f.SetUnattended(on, appClient(), 1) }

// opsOf is the ops of the events drained so far.
func (f *fixture) opsOf() []string {
	var out []string
	for _, ev := range f.events() {
		out = append(out, ev.Op)
	}
	return out
}

// assertTeamGrant fails unless sid leads a live team with grant max and roots.
func (f *fixture) assertTeamGrant(sid string, max int, roots []string) {
	f.t.Helper()
	tm, ok, err := f.m.store.LiveTeamByLead(sid)
	if err != nil || !ok || tm.Grant.MaxMembers != max || !reflect.DeepEqual(tm.Grant.Roots, roots) {
		f.t.Fatalf("team of %s = %+v ok=%v err=%v, want max_members %d roots %v", sid, tm, ok, err, max, roots)
	}
}

// Rule 1 / decision 1 (RT-1b: the person's lead request, whatever the switch): a lead request with a valid person token is
// written already approved. At the seam between the insert and the approve neither ListOpen nor a snapshot to a new
// subscriber sees it; the 201 is the approved row decided by the person, its team exists, and the only event is closed.
// Mutation gate: insert open, broadcast opened, then approve (today's order) → red.
func TestCreate_PersonLeadIsApprovedNeverOpen(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	f.personLead()
	second := f.core.Events.AddTestSubscriber()
	defer f.core.Events.RemoveTestSubscriber(second)
	ran := false
	f.m.store.afterApprovedInsert = func(*sql.Tx) error {
		ran = true
		assertInvisible(t, f.m.store, uid(1), "sid-1", "")
		if why := f.m.snapshotUnderLock(second); why != "" {
			t.Errorf("snapshot: %s", why)
		}
		var ev struct{ Value string }
		_ = json.Unmarshal(<-second.SendCh(), &ev)
		var v team.EventValue
		if err := json.Unmarshal([]byte(ev.Value), &v); err != nil || v.Op != "snapshot" || len(v.Approvals) != 0 {
			t.Errorf("snapshot at the seam = %+v (%v), want an empty one", v, err)
		}
		return nil
	}
	a := f.create(uid(1))
	if !ran {
		t.Error("the create did not go through CreateApproved")
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"closed"}) {
		t.Errorf("events = %v, want [closed]", ops)
	}
	assertDecidedByPerson(t, a, f.clock.Load())
	f.assertTeamGrant("sid-1", 3, []string{"/w"})
}

// RT-1b: an agent's own lead request while the switch is on is refused, nothing written, no event. Mutation gate: put the
// create-time approve back for the agent → 201 (red).
func TestCreate_UnattendedRefusesAnAgentsLeadRequest(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	code, body := f.do(http.MethodPost, "/api/team/approvals", f.createReq(uid(1)))
	f.assertRefusedByUnattended(code, body)
	if _, ok, err := f.m.store.Get(uid(1)); err != nil || ok {
		t.Fatalf("row: ok=%v err=%v, want none", ok, err)
	}
	if ops := f.opsOf(); len(ops) != 0 {
		t.Fatalf("events = %v, want none", ops)
	}
}

// Switch off → today's path exactly: opened, and the row stays open.
func TestCreate_UnattendedOffOpensAsToday(t *testing.T) {
	f := newFixture(t)
	if a := f.create(uid(1)); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"opened"}) {
		t.Fatalf("events = %v, want [opened]", ops)
	}
}

// Fail closed (PU-1b2 rule 1): a switch that cannot be read is off.
func TestCreate_UnattendedReadErrorIsOff(t *testing.T) {
	f := newFixture(t)
	f.unatt.on, f.unatt.err = true, errors.New("stored unattended value has no since")
	if a := f.create(uid(1)); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"opened"}) {
		t.Fatalf("events = %v, want [opened]", ops)
	}
}

// Rule 3: a replay of the same id answers the stored, approved row.
func TestCreate_PersonLeadReplayAnswersTheApprovedRow(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	f.personLead()
	first := f.create(uid(1))
	code, body := f.do(http.MethodPost, "/api/team/approvals", f.createReq(uid(1)))
	if again := decodeApproval(t, body); code != http.StatusOK || !reflect.DeepEqual(again, first) {
		t.Fatalf("replay: %d %s, want 200 with %+v", code, body, first)
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"closed"}) {
		t.Fatalf("events = %v, want [closed]", ops)
	}
}

// Rule 1: a refusal inside the create's transaction (the origin became a
// member between the create's check and the approve's re-check) is the
// create's own 409, with nothing written and nothing broadcast.
func TestCreate_PersonLeadRefusalInTheTransactionIs409NothingWritten(t *testing.T) {
	f := newFixture(t)
	f.personLead()
	f.m.store.afterApprovedInsert = func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO teams (` + teamCols + `) VALUES ('team-x', 'h:1', 'sid-2', '_def456', '{}', 'team-x', 1, 0, '', '', '')`); err != nil {
			return err
		}
		m := newMember("op-x", "team-x", "sid-1", "_abc123", 1)
		_, err := tx.Exec(`INSERT INTO team_members (`+memberCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.dest()...)
		return err
	}
	code, body := f.do(http.MethodPost, "/api/team/approvals", f.createReq(uid(1)))
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrMemberCannotLead {
		t.Fatalf("create: %d %s, want 409 %s", code, body, team.ErrMemberCannotLead)
	}
	if _, ok, err := f.m.store.Get(uid(1)); err != nil || ok {
		t.Fatalf("row: ok=%v err=%v, want none", ok, err)
	}
	if _, ok, _ := f.m.store.TeamByID("team-x"); ok {
		t.Fatal("the seam's team survived the rollback")
	}
	if ops := f.opsOf(); len(ops) != 0 {
		t.Fatalf("events = %v, want none", ops)
	}
}

// U25 caps only the daemon's approvals: a click's grant is the person's.
// Mutation gate: cap the click's grant too → red.
func TestDecide_ClickGrantIsNotCapped(t *testing.T) {
	f := newFixture(t)
	f.createReqEdit = func(r *team.CreateApprovalRequest) { r.MaxMembers = 9 }
	f.create(uid(1))
	if code, body := f.decide(uid(1), "approve"); code != http.StatusOK {
		t.Fatalf("decide: %d %s", code, body)
	}
	f.assertTeamGrant("sid-1", 9, []string{"/w"})
}

// Rule 2: begin while the switch is on writes the op claimed and the row
// approved in one transaction (the seam sees neither); 201 carries the
// claimed op, the wait answers approved at once, and the only event is
// closed.
func TestRelayBegin_UnattendedOnClaimedNeverOpen(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	ran := false
	f.m.store.afterApprovedInsert = func(*sql.Tx) error {
		ran = true
		assertInvisible(t, f.m.store, rid(2), "sid-1", rid(1))
		return nil
	}
	out := f.begin("sid-1")
	if !ran || out.Op.State != team.RelayClaimed || out.RequestID != rid(2) || f.op(rid(1)).State != team.RelayClaimed {
		t.Fatalf("begin = %+v (seam ran %v), want op %s claimed for request %s", out, ran, rid(1), rid(2))
	}
	code, body := f.do(http.MethodGet, "/api/relay/wait/"+rid(2), nil)
	if a := decodeApproval(t, body); code != http.StatusOK {
		t.Fatalf("wait: %d %s", code, body)
	} else {
		assertDecidedByUnattended(t, a, f.clock.Load())
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"closed"}) {
		t.Fatalf("events = %v, want [closed]", ops)
	}
}

// Rule 4 / D-U23-4: a member, a host switch off and a paused session are
// refused before any row, switch on or not: nothing to auto-approve.
func TestRelayBegin_UnattendedMemberPausedOrOffRaisesNothing(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	f.makeMember("sid-1")
	if code, body := f.do(http.MethodPost, "/api/relay/begin", beginReq("sid-1")); code != http.StatusConflict || decodeErr(t, body).Error != team.ErrMemberRelayIsLeads {
		t.Fatalf("member: %d %s", code, body)
	}
	f.self("sid-2", "off")
	if code, body := f.do(http.MethodPost, "/api/relay/begin", beginReq("sid-2")); code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayPaused {
		t.Fatalf("paused: %d %s", code, body)
	}
	f.switches.set(hostconfig.RelaySwitches{})
	if code, body := f.do(http.MethodPost, "/api/relay/begin", beginReq("sid-2")); code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
		t.Fatalf("off: %d %s", code, body)
	}
	if open, _ := f.m.store.ListOpen(); len(open) != 0 {
		t.Fatalf("open = %+v, want none", open)
	}
	if ops := f.opsOf(); len(ops) != 0 {
		t.Fatalf("events = %v, want none", ops)
	}
}

// logs captures the module's log lines.
func (f *fixture) logs() func() []string {
	var mu sync.Mutex
	var lines []string
	f.m.logf = func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, fmt.Sprintf(format, args...))
	}
	return func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), lines...) }
}

// countLines is how many lines hold sub.
func countLines(lines []string, sub string) int {
	n := 0
	for _, l := range lines {
		if strings.Contains(l, sub) {
			n++
		}
	}
	return n
}

// sweep runs the switch-on sweep as its caller does: under createMu.
func (f *fixture) sweep() (int, int) {
	f.m.createMu.Lock()
	defer f.m.createMu.Unlock()
	a, p, _ := f.m.sweepUnattended("switch on")
	return a, p
}

// Rule 1 / Review focus 4: the switch is read under createMu. A create
// paused just before createMu while a switch-on (fake store on + the sweep
// under createMu: the PUT route is PU-1c's) completes sees the switch on
// when it goes on: never committed open, no opened. Mutation gate: read
// the switch before taking createMu → red.
func TestCreate_SwitchOnRacesCreateNeverOpen(t *testing.T) {
	f := newFixture(t)
	entered, release := make(chan struct{}), make(chan struct{})
	f.m.beforeCreateLock = func() { close(entered); <-release }
	type answer struct {
		code int
		body []byte
	}
	done := make(chan answer)
	go func() {
		code, body := f.do(http.MethodPost, "/api/team/approvals", f.createReq(uid(1)))
		done <- answer{code, body}
	}()
	<-entered
	f.m.createMu.Lock()
	f.unatt.set(true)
	f.m.sweepUnattended("switch on")
	f.m.createMu.Unlock()
	close(release)
	a := <-done
	f.assertRefusedByUnattended(a.code, a.body)
	if ops := f.opsOf(); len(ops) != 0 {
		t.Fatalf("events = %v, want none", ops)
	}
}

// S-7 (RT-1b): a person-granted lead gets the default member cap and the origin's cwd as its only folder, whatever the request
// asked. Mutation gate: honour the request's max_members / roots → red.
func TestPersonLeadGrant_IsThreeAndTheCwd(t *testing.T) {
	for _, asked := range []int{0, 1, 5, 9} {
		f := newFixture(t)
		f.personLead()
		f.createReqEdit = chain(f.createReqEdit, func(r *team.CreateApprovalRequest) { r.MaxMembers, r.Roots = asked, []string{"/w/a"} })
		f.create(uid(1))
		f.assertTeamGrant("sid-1", 3, []string{"/w"})
	}
}

// chain runs a then b on a request.
func chain(a, b func(*team.CreateApprovalRequest)) func(*team.CreateApprovalRequest) {
	return func(r *team.CreateApprovalRequest) {
		if a != nil {
			a(r)
		}
		b(r)
	}
}

// RT-1b: the switch-on sweep and the tick refuse an open lead request (cancelled, unattended_refused) instead of approving
// it; no team, no member. Mutation gate: let the sweep approve it → red.
func TestSweepAndTick_RefuseAnOpenLeadRequest(t *testing.T) {
	for name, run := range map[string]func(f *fixture){
		"sweep": func(f *fixture) { f.sweep() },
		"tick":  func(f *fixture) { f.m.tick() },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.create(uid(1))
			f.unatt.set(true)
			run(f)
			a, _, _ := f.m.store.Get(uid(1))
			if a.State != team.StateCancelled || a.CloseReason != team.ErrUnattendedRefused {
				t.Fatalf("row = %s (%s), want cancelled / %s", a.State, a.CloseReason, team.ErrUnattendedRefused)
			}
			if _, ok, _ := f.m.store.LiveTeamByLead("sid-1"); ok {
				t.Fatal("a team was created")
			}
		})
	}
}

// D-U23-3, rule 5 (RT-1b): the switch-on sweep approves the open self_relay rows by unattended, refuses the open lead row and
// leaves both hook kinds open. Mutation gate: AutoApprovable includes hook_ask → red.
func TestSweepUnattended_ApprovesOpenSelfRelayRefusesLeadLeavesHookKinds(t *testing.T) {
	f := newFixture(t)
	lead := f.create(uid(1))
	relay := f.begin("sid-2")
	ask, perm := f.askBegin("tu-1"), f.askBeginPermission("tu-2")
	f.unatt.set(true)
	if approved, pending := f.sweep(); approved != 1 || pending != 0 {
		t.Fatalf("sweep = (%d, %d), want (1, 0)", approved, pending)
	}
	a, _, _ := f.m.store.Get(relay.RequestID)
	assertDecidedByUnattended(t, a, f.clock.Load())
	if l, _, _ := f.m.store.Get(lead.ID); l.State != team.StateCancelled || l.CloseReason != team.ErrUnattendedRefused {
		t.Fatalf("lead row = %s (%s), want cancelled / %s", l.State, l.CloseReason, team.ErrUnattendedRefused)
	}
	for _, id := range []string{ask, perm} {
		if a, _, _ := f.m.store.Get(id); a.State != team.StateOpen {
			t.Fatalf("hook row %s is %s, want open", id, a.State)
		}
	}
	if f.op(relay.Op.ID).State != team.RelayClaimed {
		t.Fatal("the self relay's op was not claimed")
	}
}

// Decision 5 / rule 6: what the switch-on sweep could not approve (a
// transient failure) the next tick approves. Mutation gate: drop
// reconcileUnattended from tick → red.
func TestTick_ApprovesWhatTheSwitchOnSweepLeftOpen(t *testing.T) {
	f := newFixture(t)
	relay := f.begin("sid-2")
	f.unatt.set(true)
	failed := false
	f.m.beforeAutoApprove = func(a team.Approval) error {
		if a.ID == relay.RequestID && !failed {
			failed = true
			return errors.New("database is locked")
		}
		return nil
	}
	if approved, pending := f.sweep(); approved != 0 || pending != 1 {
		t.Fatalf("sweep = (%d, %d), want (0, 1)", approved, pending)
	}
	f.m.tick()
	a, _, _ := f.m.store.Get(relay.RequestID)
	assertDecidedByUnattended(t, a, f.clock.Load())
	if f.op(relay.Op.ID).State != team.RelayClaimed {
		t.Fatal("the self relay's op was not claimed")
	}
}

// Rule 6's other half: with the switch off the tick approves nothing.
func TestTick_UnattendedOffApprovesNothing(t *testing.T) {
	f := newFixture(t)
	f.create(uid(1))
	f.m.tick()
	if a, _, _ := f.m.store.Get(uid(1)); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
	}
}

// Rule 6: a row a rule refuses (its origin became a member) stays open,
// and the refusal is logged once, not once per tick; a tick that approved
// nothing logs no summary. Once the row is approved and closed its entry
// goes, so a later refusal of the same id would log again. Mutation
// gates: drop the per-row set → red (three lines); log the tick's summary
// always → red.
func TestTick_RuleRefusalLogsOnce(t *testing.T) {
	f := newFixture(t)
	logs := f.logs()
	f.makeMember("sid-1")
	card := f.manualOpened("sid-1") // a member's manual relay is a person's to approve: the daemon refuses it
	f.unatt.set(true)
	for range 3 {
		f.m.tick()
	}
	if a, _, _ := f.m.store.Get(card.RequestID); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
	}
	if n := countLines(logs(), "not auto-approved"); n != 1 {
		t.Fatalf("%d refusal lines in %q, want 1", n, logs())
	}
	if n := countLines(logs(), "unattended sweep (tick)"); n != 0 {
		t.Fatalf("%d tick summaries in %q, want 0", n, logs())
	}
}

// The per-row set forgets a row once it is no longer open (here it was
// cancelled), at the next sweep: it does not grow with every refused row
// of the daemon's life.
func TestTick_RefusalSetForgetsClosedRows(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	card := f.manualOpened("sid-1")
	f.unatt.set(true)
	f.m.tick()
	if _, ok := f.m.notAutoApproved[card.RequestID]; !ok {
		t.Fatal("the refusal was not remembered")
	}
	f.unatt.set(false)
	relay := f.begin("sid-2") // an open row that keeps the next tick sweeping
	if code, body := f.do(http.MethodDelete, "/api/team/approvals/"+card.RequestID, nil); code != http.StatusOK {
		t.Fatalf("cancel: %d %s", code, body)
	}
	f.unatt.set(true)
	f.m.tick()
	if a, _, _ := f.m.store.Get(relay.RequestID); a.State != team.StateApproved {
		t.Fatalf("relay row %s, want approved", a.State)
	}
	if len(f.m.notAutoApproved) != 0 {
		t.Fatalf("set = %v, want empty", f.m.notAutoApproved)
	}
}

// Rule 7: Start sweeps when the switch is on (the daemon restarted while
// requests were open), before its sweeper's first tick. Mutation gate:
// drop the boot sweep from Start → red.
func TestStart_UnattendedOnSweepsAtBoot(t *testing.T) {
	f := newFixture(t)
	f.skipRetiredStep()
	f.create(uid(1)) // a lead request: refused at boot (RT-1b)
	relay := f.begin("sid-2")
	f.unatt.set(true)
	if err := f.m.Start(context.Background()); err != nil { // newFixture's Cleanup stops it
		t.Fatal(err)
	}
	a, _, _ := f.m.store.Get(relay.RequestID)
	assertDecidedByUnattended(t, a, f.clock.Load())
	if l, _, _ := f.m.store.Get(uid(1)); l.State != team.StateCancelled || l.CloseReason != team.ErrUnattendedRefused {
		t.Fatalf("lead row = %s (%s), want cancelled / %s", l.State, l.CloseReason, team.ErrUnattendedRefused)
	}
}

// Rule 7: with the switch off, Start approves nothing.
func TestStart_UnattendedOffLeavesRowsOpen(t *testing.T) {
	f := newFixture(t)
	f.create(uid(1))
	if err := f.m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if a, _, _ := f.m.store.Get(uid(1)); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
	}
}

// Rule 9: a click and the daemon race on the CAS; exactly one wins and one
// closed is broadcast. A losing click answers 409 already_decided carrying
// the row decided by unattended. The row is a self_relay one: a lead request
// is refused by the sweep (RT-1b: cancelled, no decider), so it is no race
// between two deciders.
func TestDecide_RacesUnattendedOneWins(t *testing.T) {
	f := newFixture(t)
	relay := f.begin("sid-2")
	f.events()
	f.unatt.set(true)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); f.sweep() }()
	code, body := f.decide(relay.RequestID, "approve")
	wg.Wait()
	a, _, _ := f.m.store.Get(relay.RequestID)
	switch code {
	case http.StatusOK:
		if a.DecidedBy == nil || a.DecidedBy.Kind != "app" {
			t.Fatalf("click won but the row is decided by %+v", a.DecidedBy)
		}
	case http.StatusConflict:
		e := decodeErr(t, body)
		if e.Error != team.ErrAlreadyDecided || e.Approval == nil || e.Approval.DecidedBy == nil || e.Approval.DecidedBy.Kind != team.ClientKindUnattended {
			t.Fatalf("click lost: %s", body)
		}
	default:
		t.Fatalf("decide: %d %s", code, body)
	}
	if ops := f.opsOf(); !reflect.DeepEqual(ops, []string{"closed"}) {
		t.Fatalf("events = %v, want one closed", ops)
	}
}

// Review (PU-1b3) H1, at boot: a self_relay row left open across a restart
// longer than its deadline is overdue; Start extends its lease, but the
// boot sweep must not approve it — the op stays unclaimed and the first
// tick's expiry close makes it a timeout. Mutation gate: drop the expiry
// guard from the daemon's approve → red (approved, op claimed).
func TestStart_UnattendedLeavesAnOverdueRowToTheSweeper(t *testing.T) {
	f := newFixture(t)
	f.skipRetiredStep()
	relay := f.begin("sid-2")
	f.clock.Add(team.SelfRelayDeadlineS * 1000) // the daemon was down past the deadline
	f.unatt.set(true)
	if err := f.m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if a, _, _ := f.m.store.Get(relay.RequestID); a.State != team.StateOpen {
		t.Fatalf("after the boot sweep the row is %s, want open", a.State)
	}
	if st := f.op(relay.Op.ID).State; st != team.RelayAwaitingApproval {
		t.Fatalf("op %s, want %s", st, team.RelayAwaitingApproval)
	}
	if len(f.m.notAutoApproved) != 0 {
		t.Fatalf("refusal set = %v, want empty", f.m.notAutoApproved)
	}
	_ = f.m.Stop(context.Background()) // join the sweeper: the test ticks
	f.m.tick()
	if a, _, _ := f.m.store.Get(relay.RequestID); a.State != team.StateTimeout {
		t.Fatalf("after the tick the row is %s, want timeout", a.State)
	}
	if st := f.op(relay.Op.ID).State; st == team.RelayClaimed {
		t.Fatal("the overdue row's op was claimed")
	}
}

// Review (PU-1b3) H1, at the tick: when the tick's expiry close of an
// overdue row fails (a transient storage error), the same tick's
// reconciliation does not approve it and does not count it as pending;
// the next tick closes it. Both overdue shapes: a passed deadline
// (timeout) and an expired lease (abandoned). Mutation gate: drop the
// expiry guard from the daemon's approve → red.
func TestTick_FailedExpiryCloseIsNotApproved(t *testing.T) {
	for _, c := range []struct {
		name    string
		advance int64
		want    team.State
	}{
		{"deadline", team.SelfRelayDeadlineS * 1000, team.StateTimeout},
		{"lease", team.LeaseS * 1000, team.StateAbandoned},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			relay := f.begin("sid-2")
			f.clock.Add(c.advance)
			f.unatt.set(true)
			failed := false
			f.m.beforeCloseExpired = func(id string) error {
				if id == relay.RequestID && !failed {
					failed = true
					return errors.New("database is locked")
				}
				return nil
			}
			f.m.tick()
			if !failed {
				t.Fatal("the tick did not try to close the overdue row")
			}
			if a, _, _ := f.m.store.Get(relay.RequestID); a.State != team.StateOpen {
				t.Fatalf("after the failed close the row is %s, want open", a.State)
			}
			if st := f.op(relay.Op.ID).State; st != team.RelayAwaitingApproval {
				t.Fatalf("op %s, want %s", st, team.RelayAwaitingApproval)
			}
			f.m.createMu.Lock()
			approved, pending, _ := f.m.sweepUnattended(sweepTick)
			f.m.createMu.Unlock()
			if approved != 0 || pending != 0 {
				t.Fatalf("sweep of the overdue row = (%d, %d), want (0, 0)", approved, pending)
			}
			if len(f.m.notAutoApproved) != 0 {
				t.Fatalf("refusal set = %v, want empty", f.m.notAutoApproved)
			}
			f.m.tick()
			if a, _, _ := f.m.store.Get(relay.RequestID); a.State != c.want {
				t.Fatalf("after the next tick the row is %s, want %s", a.State, c.want)
			}
		})
	}
}

// Review (PU-1b3) H1: the guard holds on the U13 branch too — an overdue
// self_relay row whose origin became a member is not cancelled by the
// daemon's approve either; it is the sweeper's. Mutation gate: drop
// UnexpiredAt from the member-cancel Close → red (cancelled).
func TestSweepUnattended_OverdueMemberRelayIsLeftToTheSweeper(t *testing.T) {
	f := newFixture(t)
	relay := f.begin("sid-1")
	f.makeMember("sid-1")
	f.clock.Add(team.SelfRelayDeadlineS * 1000)
	f.unatt.set(true)
	if approved, pending := f.sweep(); approved != 0 || pending != 0 {
		t.Fatalf("sweep = (%d, %d), want (0, 0)", approved, pending)
	}
	if a, _, _ := f.m.store.Get(relay.RequestID); a.State != team.StateOpen {
		t.Fatalf("row %s, want open", a.State)
	}
	if st := f.op(relay.Op.ID).State; st != team.RelayAwaitingApproval {
		t.Fatalf("op %s, want %s", st, team.RelayAwaitingApproval)
	}
}

// Review (PU-1b3) M2: the refusal set forgets a closed row at the next
// tick even when nothing AutoApprovable is open any more — no open row at
// all, or only a hook row — so it cannot grow for the daemon's life.
// Mutation gate: drop the tick's forget when it does not sweep → red.
func TestTick_RefusalSetForgetsClosedRowsWithNothingToSweep(t *testing.T) {
	for _, c := range []struct {
		name string
		open func(f *fixture)
	}{
		{"nothing open", func(*fixture) {}},
		{"only a hook row", func(f *fixture) { f.askBegin("tu-1") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			f.makeMember("sid-1")
			card := f.manualOpened("sid-1")
			f.unatt.set(true)
			f.m.tick()
			if _, ok := f.m.notAutoApproved[card.RequestID]; !ok {
				t.Fatal("the refusal was not remembered")
			}
			if code, body := f.do(http.MethodDelete, "/api/team/approvals/"+card.RequestID, nil); code != http.StatusOK {
				t.Fatalf("cancel: %d %s", code, body)
			}
			c.open(f)
			f.m.tick()
			if len(f.m.notAutoApproved) != 0 {
				t.Fatalf("set = %v, want empty", f.m.notAutoApproved)
			}
		})
	}
}
