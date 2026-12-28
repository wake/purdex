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
func (f *fixture) sweep() int {
	f.m.createMu.Lock()
	defer f.m.createMu.Unlock()
	return f.m.sweepUnattended("switch on")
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

// Rule 6's other half: with the switch off the tick approves nothing.
func TestTick_UnattendedOffApprovesNothing(t *testing.T) {
	f := newFixture(t)
	f.create(uid(1))
	f.m.tick()
	if a, _, _ := f.m.store.Get(uid(1)); a.State != team.StateOpen {
		t.Fatalf("state %s, want open", a.State)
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

// D-U23-3, rule 5 (RT-1b): the switch-on sweep refuses the open lead row and leaves both hook kinds and a self_relay card open
// (the daemon approves no relay). Mutation gate: the sweep touches hook_ask → red.
func TestSweepUnattended_RefusesLeadLeavesHookKindsAndRelayCardsOpen(t *testing.T) {
	f := newFixture(t)
	lead := f.create(uid(1))
	relay := f.seedSelfCard(beginReq("sid-2"))
	ask, perm := f.askBegin("tu-1"), f.askBeginPermission("tu-2")
	f.unatt.set(true)
	if refused := f.sweep(); refused != 1 {
		t.Fatalf("sweep refused %d, want 1", refused)
	}
	if l, _, _ := f.m.store.Get(lead.ID); l.State != team.StateCancelled || l.CloseReason != team.ErrUnattendedRefused {
		t.Fatalf("lead row = %s (%s), want cancelled / %s", l.State, l.CloseReason, team.ErrUnattendedRefused)
	}
	for _, id := range []string{ask, perm, relay.RequestID} {
		if a, _, _ := f.m.store.Get(id); a.State != team.StateOpen {
			t.Fatalf("row %s is %s, want open", id, a.State)
		}
	}
}

// Rule 7: Start sweeps when the switch is on (the daemon restarted while requests were open), before its sweeper's first tick:
// an agent's lead request is refused. Mutation gate: drop the boot sweep from Start -> red.
func TestStart_UnattendedOnRefusesAnOpenLeadRequestAtBoot(t *testing.T) {
	f := newFixture(t)
	f.skipRetiredStep()
	f.create(uid(1))
	f.unatt.set(true)
	if err := f.m.Start(context.Background()); err != nil { // newFixture's Cleanup stops it
		t.Fatal(err)
	}
	if l, _, _ := f.m.store.Get(uid(1)); l.State != team.StateCancelled || l.CloseReason != team.ErrUnattendedRefused {
		t.Fatalf("lead row = %s (%s), want cancelled / %s", l.State, l.CloseReason, team.ErrUnattendedRefused)
	}
}
