package teammod

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/middleware"
	peersmod "github.com/wake/purdex/internal/module/peers"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

// MR-3a-1 (member relay spec §3.4, D5, D10): the lead relays a member that lives on another host. The op is recorded on this
// host as `forwarded` in the same transaction as the `relay` command; only a refusal of that command, a `moved` with the op's
// id, a `relay_failed` or (MR-3a-2) the void / unpair can end it, each as a compare-and-set FROM `forwarded`.

const fwdOp = "11111111-1111-4111-8111-0000000000f1"

// fwdRelayFixture: a team led here (h:1), a remote member abc12 (session sid-abc12, ref _rabc12, mk1) on hostM = alias air26,
// which announces `relay`.
func fwdRelayFixture(t *testing.T) (*fixture, *fakeHostCaller) {
	t.Helper()
	f, fc := remoteFixture(t)
	fc.caps["hostM"] = ipeers.TeamCaps{Kinds: append(append([]string{}, allKinds...), CmdRelay), AllowTeam: true}
	f.remoteRow("abc12", "hostM", "mk1", rowActive)
	f.core.CfgMu.Lock()
	f.core.Cfg.Peers.Hosts = []config.PeerHost{{Alias: "air26", URL: "https://air26.example", HostID: "hostM", InboundToken: "i", AllowTeam: true}}
	f.core.CfgMu.Unlock()
	return f, fc
}

func memberPrincipal() *middleware.Principal {
	return &middleware.Principal{Kind: middleware.PrincipalHost, Alias: "air26", HostID: "hostM"}
}

// relayForwarded creates the lead's relay of the remote member and returns the op.
func (f *fixture) relayForwarded(id string) team.RelayOp {
	f.t.Helper()
	code, op, ae := f.createRelay(id, "/tmp/10.sock", "air26/"+remoteRef)
	if code != http.StatusCreated {
		f.t.Fatalf("create relay: %d %+v", code, ae)
	}
	return op
}

func movedOf(opID, fid string) team.TeamFact {
	return team.TeamFact{ID: fid, Kind: team.FactMoved, ToHostID: "h:1", TeamID: uid(1), MK: "mk1", OpID: opID,
		NewSession: "sid-new", NewRef: "_nnn222", PID: 88, ProcStart: "ps2", Pane: "%7", Title: "ios"}
}

func relayFailedOf(opID, fid, state, reason string) team.TeamFact {
	return team.TeamFact{ID: fid, Kind: team.FactRelayFailed, ToHostID: "h:1", TeamID: uid(1), MK: "mk1", OpID: opID, State: state, Reason: reason}
}

func (f *fixture) relayCommands() []commandRow { return f.commandsOf(CmdRelay) }

// ---- create ----

func TestForwarded_CreateRecordsTheOpAndTheCommandTogether(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	if op.State != team.RelayForwarded || op.HostID != "hostM" || op.SessionID != "sid-abc12" || op.Ref != remoteRef || op.TeamID != uid(1) {
		t.Fatalf("op = %+v", op)
	}
	cmds := f.relayCommands()
	if len(cmds) != 1 || cmds[0].HostID != "hostM" || cmds[0].MK != "mk1" || cmds[0].TeamID != uid(1) {
		t.Fatalf("commands = %+v", cmds)
	}
	var body team.TeamCommand
	if err := json.Unmarshal(cmds[0].Body, &body); err != nil || body.Kind != team.CommandRelay || body.OpID != fwdOp || body.ToHostID != "hostM" || body.MK != "mk1" || body.ID == fwdOp {
		t.Fatalf("body = %+v err=%v (op_id must be the op's, the command's own id another)", body, err)
	}
	// the member host refuses a relay command without created_at (command_expired); it is the op's creation time
	if body.CreatedAt != op.CreatedAt || body.CreatedAt == 0 {
		t.Fatalf("created_at = %d, want the op's %d", body.CreatedAt, op.CreatedAt)
	}
	if len(f.sender.calls()) != 0 {
		t.Fatalf("a local control message was sent for a remote member: %+v", f.sender.calls())
	}
}

// Fault injection between the op's insert and the command's enqueue: neither exists. Mutation: enqueue after the commit → the
// op survives (red).
func TestForwarded_AFailureBetweenTheOpAndTheCommandLeavesNeither(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.m.store.afterRelayCommandEnqueue = func() error { return errInjected }
	code, _, _ := f.createRelay(fwdOp, "/tmp/10.sock", "air26/"+remoteRef)
	if code != http.StatusInternalServerError {
		t.Fatalf("create = %d, want 500", code)
	}
	if _, ok, _ := f.m.store.GetRelayOp(fwdOp); ok {
		t.Fatal("the op was left without its command")
	}
	if n := len(f.relayCommands()); n != 0 {
		t.Fatalf("%d commands left", n)
	}
}

// M that does not announce `relay` (or one that has not allowed this host, or cannot be reached) is told before anything is written.
func TestForwarded_RefusedWhenTheHostCannotApplyIt(t *testing.T) {
	cases := []struct {
		name   string
		caps   ipeers.TeamCaps
		err    error
		status int
		code   string
	}{
		{"no relay in kinds", ipeers.TeamCaps{Kinds: allKinds, AllowTeam: true}, nil, 409, team.ErrRelayUnsupported},
		{"team not allowed", ipeers.TeamCaps{Kinds: append(append([]string{}, allKinds...), CmdRelay), AllowTeam: false}, nil, 409, "host_not_allowed"},
		{"unreachable", ipeers.TeamCaps{}, errInjected, 503, "remote_unreachable"},
	}
	for _, tc := range cases {
		f, fc := fwdRelayFixture(t)
		fc.caps["hostM"], fc.capsErr = tc.caps, tc.err
		code, _, ae := f.createRelay(fwdOp, "/tmp/10.sock", "air26/"+remoteRef)
		if code != tc.status || ae.Error != tc.code {
			t.Errorf("%s: %d %s, want %d %s", tc.name, code, ae.Error, tc.status, tc.code)
		}
		if _, ok, _ := f.m.store.GetRelayOp(fwdOp); ok || len(f.relayCommands()) != 0 {
			t.Errorf("%s: something was written", tc.name)
		}
	}
}

func TestForwarded_ReplayAndOneOpenAndNotActive(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	code, again, _ := f.createRelay(fwdOp, "/tmp/10.sock", "air26/"+remoteRef)
	if code != http.StatusOK || again.ID != op.ID || len(f.relayCommands()) != 1 {
		t.Fatalf("replay = %d %+v, %d commands", code, again, len(f.relayCommands()))
	}
	code, _, ae := f.createRelay("11111111-1111-4111-8111-0000000000f2", "/tmp/10.sock", "air26/"+remoteRef)
	if code != http.StatusConflict || ae.Error != team.ErrRelayOpen {
		t.Fatalf("second open op = %d %s, want 409 relay_open", code, ae.Error)
	}
	g, _ := fwdRelayFixture(t)
	if _, err := g.m.store.db.Exec(`UPDATE team_members SET state = 'releasing' WHERE spawn_op = 'abc12'`); err != nil {
		t.Fatal(err)
	}
	if code, _, ae := g.createRelay(fwdOp, "/tmp/10.sock", "air26/"+remoteRef); code != http.StatusConflict || ae.Error != team.ErrNotYourMember {
		t.Fatalf("not active = %d %s, want 409 not_your_member", code, ae.Error)
	}
}

// A mod's report can never move a forwarded op: the op is not on this host's mod.
func TestForwarded_AModReportDoesNotMoveIt(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	for _, to := range []team.RelayState{team.RelayClaimed, team.RelayCleared, team.RelayDone, team.RelayFailed, team.RelayCancelled, team.RelayRequested} {
		if relayTransitionOK(team.RelayKindMember, team.RelayForwarded, to) {
			t.Errorf("forwarded → %s is a report transition", to)
		}
	}
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v", got)
	}
}

// ---- the command's answer ----

func (f *fixture) settleRelayCommand(res func(id string) any, refusedCode string) {
	f.t.Helper()
	cmds := f.relayCommands()
	if len(cmds) != 1 {
		f.t.Fatalf("%d relay commands", len(cmds))
	}
	r := refusedBy(refusedCode)
	if refusedCode == "" {
		r = answerOf(cmds[0].ID, res(cmds[0].ID))
	}
	if _, err := f.m.store.SettleCommand(cmds[0].ID, r, f.clock.Load(), remoteOutcomes{m: f.m}); err != nil {
		f.t.Fatalf("settle: %v", err)
	}
}

func TestForwarded_ARefusedCommandFailsTheOpWithItsCode(t *testing.T) {
	for _, code := range []string{"relay_open", team.ErrRelayUnsupported, "host_not_allowed", team.ErrNotYourMember} {
		f, _ := fwdRelayFixture(t)
		op := f.relayForwarded(fwdOp)
		f.settleRelayCommand(nil, code)
		got := f.op(op.ID)
		if got.State != team.RelayFailed || got.Reason != code {
			t.Errorf("%s: op = %+v, want failed/%s", code, got, code)
		}
	}
}

func TestForwarded_AnAcceptedCommandChangesNothing(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.settleRelayCommand(func(string) any { return team.RelayCommandOutcome{State: "accepted"} }, "")
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v, want forwarded", got)
	}
}

// ---- moved ----

func TestForwarded_MovedWithTheOpsIdEndsItDoneAndMovesTheRow(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	code, body := f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	if code != 200 || !strings.Contains(string(body), `"applied"`) {
		t.Fatalf("moved = %d %s", code, body)
	}
	got := f.op(op.ID)
	if got.State != team.RelayDone || got.NewSessionID != "sid-new" || got.NewRef != "_nnn222" {
		t.Fatalf("op = %+v, want done with the new session and ref", got)
	}
	if row := f.dumpMember("abc12"); row.Session != "sid-new" || row.Ref != "_nnn222" {
		t.Fatalf("row = %+v", row)
	}
}

// `--wait` (the op's long-poll) returns the done op with its new session and ref.
func TestForwarded_AWaitingPollGetsTheDoneOp(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	var (
		wg   sync.WaitGroup
		got  team.RelayOp
		code int
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		c, body := f.do(http.MethodGet, "/api/relay/ops/"+op.ID+"?wait=5", nil)
		code = c
		_ = json.Unmarshal(body, &got)
	}()
	waitForWaiter(t, f, op.ID)
	start := time.Now()
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	wg.Wait()
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("the poll took %s after the fact: nothing woke it", d)
	}
	if code != 200 || got.State != team.RelayDone || got.NewRef != "_nnn222" {
		t.Fatalf("poll = %d %+v", code, got)
	}
}

func TestForwarded_TheLeadIsToldWithAddressableRefs(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	want := "[pdx team] member 接力完成：air26/_rabc12 → air26/_nnn222"
	waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
	if got := f.leadNotices()[0]; got != want {
		t.Fatalf("notice = %q, want %q", got, want)
	}
}

// ---- relay_failed ----

func TestForwarded_RelayFailedEndsTheOpFailedOrCancelled(t *testing.T) {
	for _, state := range []string{"failed", "cancelled"} {
		f, _ := fwdRelayFixture(t)
		op := f.relayForwarded(fwdOp)
		code, body := f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, state, "member_unresponsive"))
		if code != 200 || !strings.Contains(string(body), `"applied"`) {
			t.Fatalf("%s: %d %s", state, code, body)
		}
		got := f.op(op.ID)
		if string(got.State) != state || got.Reason != "member_unresponsive" {
			t.Errorf("%s: op = %+v", state, got)
		}
		waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
		if n := f.leadNotices()[0]; !strings.Contains(n, "air26/_rabc12") || !strings.Contains(n, "member_unresponsive") {
			t.Errorf("%s: notice = %q", state, n)
		}
	}
}

func TestForwarded_RelayFailedReplayAnswersTheStoredOutcomeAndTellsOnce(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, "failed", "member_gone"))
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, "failed", "member_gone"))
	waitFor(t, func() bool { return len(f.leadNotices()) >= 1 })
	time.Sleep(60 * time.Millisecond)
	if n := len(f.leadNotices()); n != 1 {
		t.Fatalf("%d notices, want 1", n)
	}
}

func TestForwarded_RelayFailedValidation(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	for name, fact := range map[string]team.TeamFact{
		"state done":    relayFailedOf(fwdOp, factUUID1, "done", "x"),
		"no state":      relayFailedOf(fwdOp, factUUID1, "", "x"),
		"no op id":      relayFailedOf("", factUUID1, "failed", "x"),
		"control chars": relayFailedOf(fwdOp, factUUID1, "failed", "a\nb"),
	} {
		if code, body := f.postFact(memberPrincipal(), fact); code != 400 {
			t.Errorf("%s: %d %s, want 400", name, code, body)
		}
	}
	if got := f.op(fwdOp); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v", got)
	}
}

// One mutation per binding predicate (host, team, mk, the op's own session): each leaves the op forwarded.
func TestForwarded_RelayFailedBinding(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.core.CfgMu.Lock()
	f.core.Cfg.Peers.Hosts = append(f.core.Cfg.Peers.Hosts, config.PeerHost{Alias: "other", URL: "https://o.example", HostID: "hostN", InboundToken: "j", AllowTeam: true})
	f.core.CfgMu.Unlock()
	f.remoteRow("def34", "hostM", "mk2", rowActive) // another member of the same host
	f.remoteRow("ghi56", "hostN", "mk3", rowActive) // a member of another host
	otherHost := &middleware.Principal{Kind: middleware.PrincipalHost, Alias: "other", HostID: "hostN"}
	cases := map[string]struct {
		p    *middleware.Principal
		mut  func(*team.TeamFact)
		want int
	}{
		"another host, its own member (the op is hostM's)": {otherHost, func(x *team.TeamFact) { x.MK = "mk3" }, 200},
		"another host, the mk of hostM's member":           {otherHost, func(x *team.TeamFact) {}, 409},
		"another team":                                     {memberPrincipal(), func(x *team.TeamFact) { x.TeamID = uid(2) }, 409},
		"another member's mk (not the op's)":               {memberPrincipal(), func(x *team.TeamFact) { x.MK = "mk2" }, 200},
		"no such mk":                                       {memberPrincipal(), func(x *team.TeamFact) { x.MK = "nope" }, 409},
		"an op id that is not this host's op":              {memberPrincipal(), func(x *team.TeamFact) { x.OpID = "11111111-1111-4111-8111-0000000000ee" }, 200},
	}
	n := 0
	for name, tc := range cases {
		n++
		fact := relayFailedOf(fwdOp, fmt.Sprintf("b%07d-2222-4222-8222-222222222222", n), "failed", "x")
		tc.mut(&fact)
		code, body := f.postFact(tc.p, fact)
		if code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, code, body, tc.want)
		}
		if tc.want == 200 && !strings.Contains(string(body), `"ignored"`) {
			t.Errorf("%s: %s, want ignored", name, body)
		}
		if got := f.op(op.ID); got.State != team.RelayForwarded {
			t.Fatalf("%s moved the op: %+v", name, got)
		}
	}
}

// ---- reverse arrival (D10): whichever lands first ends it; the others are logged and ignored; moved still moves the row ----

func TestForwarded_ReverseArrival_MovedThenALateRefusal(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	f.settleRelayCommand(nil, "relay_open")
	if got := f.op(op.ID); got.State != team.RelayDone || got.NewRef != "_nnn222" {
		t.Fatalf("a late refusal changed the done op: %+v", got)
	}
}

func TestForwarded_ReverseArrival_RelayFailedThenALateRefusal(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, "failed", "member_gone"))
	f.settleRelayCommand(nil, "relay_open")
	if got := f.op(op.ID); got.State != team.RelayFailed || got.Reason != "member_gone" {
		t.Fatalf("a late refusal rewrote the failure: %+v", got)
	}
}

func TestForwarded_ReverseArrival_ARefusalThenALateMovedKeepsTheOpFailedButMovesTheRow(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.settleRelayCommand(nil, "relay_open")
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	got := f.op(op.ID)
	if got.State != team.RelayFailed || got.Reason != "relay_open" || got.NewSessionID != "" {
		t.Fatalf("a late moved rewrote the failed op: %+v", got)
	}
	if row := f.dumpMember("abc12"); row.Session != "sid-new" || row.Ref != "_nnn222" {
		t.Fatalf("the session did move on its host; the row = %+v", row)
	}
}

func TestForwarded_ReverseArrival_RelayFailedThenALateMovedAndMovedThenALateRelayFailed(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, "cancelled", "denied"))
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID2))
	if got := f.op(op.ID); got.State != team.RelayCancelled || got.Reason != "denied" {
		t.Fatalf("op = %+v, want cancelled/denied kept", got)
	}
	g, _ := fwdRelayFixture(t)
	op2 := g.relayForwarded(fwdOp)
	g.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	g.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID2, "failed", "member_gone"))
	if got := g.op(op2.ID); got.State != team.RelayDone {
		t.Fatalf("op = %+v, want done kept", got)
	}
}

// ---- D10: the timers and the boot do not see a forwarded op ----

func TestForwarded_TheStallTimerAndTheBootLeaveItAlone(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.clock.Add(3 * 60 * minute)
	f.sweepTimeouts()
	f.m.reconcileRelays()
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("a timer or the boot touched a forwarded op: %+v", got)
	}
}

// moved with no op id (a person's /relay on M) leaves a forwarded op of the same member alone: it is not that op's answer.
func TestForwarded_AMovedWithoutAnOpIdDoesNotEndTheOp(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.postFact(memberPrincipal(), movedOf("", factUUID1))
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v", got)
	}
}

// A refused command ends the op: the long-poll is woken and the lead is told once, with the member's address.
func TestForwarded_ARefusalWakesThePollAndTellsTheLead(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	var (
		wg  sync.WaitGroup
		got team.RelayOp
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, body := f.do(http.MethodGet, "/api/relay/ops/"+op.ID+"?wait=5", nil)
		_ = json.Unmarshal(body, &got)
	}()
	waitForWaiter(t, f, op.ID)
	start := time.Now()
	f.settleRelayCommand(nil, "relay_open")
	wg.Wait()
	if d := time.Since(start); d > 2*time.Second || got.State != team.RelayFailed {
		t.Fatalf("poll after %s: %+v", d, got)
	}
	waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
	if n := f.leadNotices()[0]; n != "[pdx team] member 接力失敗：air26/_rabc12（relay_open）" {
		t.Fatalf("notice = %q", n)
	}
}

// codex R1: what a settle noted for after its commit dies with a settle that did not commit — a later settle must not tell the
// lead about an op that another cause ended in between. Mutation: one shared list of noted ids → two notices (red).
type failAfterApply struct{ m *Module }

func (o failAfterApply) ApplyOutcome(tx *sql.Tx, c commandRow, res peersmod.CallResult) error {
	if err := (remoteOutcomes{m: o.m}).ApplyOutcome(tx, c, res); err != nil {
		return err
	}
	return errInjected
}

func TestForwarded_ASettleThatDidNotCommitLeavesNothingToTellLater(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	cmds := f.relayCommands()
	if _, err := f.m.store.SettleCommand(cmds[0].ID, refusedBy("relay_open"), f.clock.Load(), failAfterApply{f.m}); err == nil {
		t.Fatal("the injected failure did not surface")
	}
	if got := f.op(fwdOp); got.State != team.RelayForwarded {
		t.Fatalf("a rolled back settle ended the op: %+v", got)
	}
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID1, "failed", "member_gone")) // another cause ends it, and tells once
	waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
	f.settleRemote(CmdRelease, "r9", "mk1", answerOf("r9", map[string]string{"state": "ok"})) // an unrelated settle commits
	time.Sleep(80 * time.Millisecond)
	if n := len(f.leadNotices()); n != 1 {
		t.Fatalf("%d notices, want 1", n)
	}
}

// codex attack: only an explicit `accepted` for THIS command settles it. A 2xx with another command's id, no outcome or an
// unknown state is a broken or newer peer: the command stays pending (sent again) and the op stays forwarded, never done with
// nothing behind it.
func TestForwarded_OnlyAnAcceptedAnswerSettlesTheCommand(t *testing.T) {
	bad := map[string]func(id string) peersmod.CallResult{
		"another command's id": func(string) peersmod.CallResult {
			return answerOf("someone-else", team.RelayCommandOutcome{State: "accepted"})
		},
		"no outcome":    func(id string) peersmod.CallResult { return answerOf(id, nil) },
		"unknown state": func(id string) peersmod.CallResult { return answerOf(id, team.RelayCommandOutcome{State: "maybe"}) },
		"applied (an adopt's word)": func(id string) peersmod.CallResult {
			return answerOf(id, map[string]string{"state": "applied"})
		},
	}
	for name, mk := range bad {
		f, _ := fwdRelayFixture(t)
		f.relayForwarded(fwdOp)
		c := f.relayCommands()[0]
		if settled, err := f.m.store.SettleCommand(c.ID, mk(c.ID), f.clock.Load(), remoteOutcomes{m: f.m}); err == nil || settled {
			t.Errorf("%s: settled=%v err=%v, want an error and nothing settled", name, settled, err)
		}
		if got := f.cmdState(c.ID); got.State != cmdPending {
			t.Errorf("%s: command is %s, want pending", name, got.State)
		}
		if got := f.op(fwdOp); got.State != team.RelayForwarded {
			t.Errorf("%s: op = %+v", name, got)
		}
	}
}

// 1f review: the op is bound to the member by the `relay` command this host queued for it, not by the session the row has now.
// The command is still on its way, a person relays the member by hand on its host (a `moved` without an op id moves the row),
// then the command reaches the new session and its relay answers with the op's id: the op still ends.
func TestForwarded_AMovedWithTheOpIdEndsItAfterAPersonsMovedChangedTheRowsSession(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	person := movedOf("", factUUID1)
	person.NewSession, person.NewRef = "sid-person", "_ppp111"
	if code, body := f.postFact(memberPrincipal(), person); code != 200 || !strings.Contains(string(body), `"applied"`) {
		t.Fatalf("person's moved: %d %s", code, body)
	}
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v", got)
	}
	if code, body := f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID2)); code != 200 || !strings.Contains(string(body), `"applied"`) {
		t.Fatalf("the op's moved: %d %s", code, body)
	}
	if got := f.op(op.ID); got.State != team.RelayDone || got.NewSessionID != "sid-new" {
		t.Fatalf("op = %+v, want done", got)
	}
}

// The same for a relay_failed after the row moved.
func TestForwarded_ARelayFailedEndsTheOpAfterAPersonsMovedChangedTheRowsSession(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	person := movedOf("", factUUID1)
	person.NewSession, person.NewRef = "sid-person", "_ppp111"
	f.postFact(memberPrincipal(), person)
	f.postFact(memberPrincipal(), relayFailedOf(fwdOp, factUUID2, "failed", "member_gone"))
	if got := f.op(fwdOp); got.State != team.RelayFailed {
		t.Fatalf("op = %+v", got)
	}
}

// ---- D9: the command expires; its void ends the op ----

func (f *fixture) voidsOf() []commandRow { return f.commandsOf(CmdVoid) }

func TestForwardedVoid_ARelayCommandNotDoneIn10MinutesIsVoided(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	cmd := f.relayCommands()[0]
	f.clock.Add(commandExpiryMS - 1_000)
	f.m.expireCommands()
	if len(f.voidsOf()) != 0 {
		t.Fatal("voided early")
	}
	f.clock.Add(1_000)
	f.m.expireCommands()
	if st := f.cmdState(cmd.ID).State; st != cmdVoid {
		t.Fatalf("command = %s, want void", st)
	}
	voids := f.voidsOf()
	if len(voids) != 1 {
		t.Fatalf("%d voids", len(voids))
	}
	var body team.TeamCommand
	if err := json.Unmarshal(voids[0].Body, &body); err != nil || body.CommandID != cmd.ID || body.TeamID != uid(1) || body.MK != "mk1" {
		t.Fatalf("void = %+v err=%v", body, err)
	}
	if got := f.op(op.ID); got.State != team.RelayForwarded {
		t.Fatalf("the op ends by the void's outcome, not by the expiry: %+v", got)
	}
}

// An expired relay command is never sent (the pump's head skips it, as for an adopt).
func TestForwardedVoid_AnExpiredRelayCommandIsNeverSent(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	f.clock.Add(commandExpiryMS)
	ob := &commandOutbox{s: f.m.store, out: remoteOutcomes{m: f.m}, now: f.m.now}
	if _, _, ok, err := ob.Head("hostM"); err != nil || ok {
		t.Fatalf("head ok=%v err=%v: an expired relay command is still offered", ok, err)
	}
}

// The void's outcome: not_applied and undone end the op failed{remote_unreachable}; too_late leaves it for the fact.
// Mutation gate: end it on too_late too → red.
func TestForwardedVoid_TheOutcomeEndsTheOpOnlyWhenTheCommandDidNotRun(t *testing.T) {
	for state, want := range map[string]team.RelayState{team.VoidNotApplied: team.RelayFailed, team.VoidUndone: team.RelayFailed, team.VoidTooLate: team.RelayForwarded} {
		f, _ := fwdRelayFixture(t)
		op := f.relayForwarded(fwdOp)
		f.clock.Add(commandExpiryMS)
		f.m.expireCommands()
		void := f.voidsOf()[0]
		if _, err := f.m.store.SettleCommand(void.ID, answerOf(void.ID, team.VoidOutcome{State: state}), f.clock.Load(), remoteOutcomes{m: f.m}); err != nil {
			t.Fatalf("%s: settle: %v", state, err)
		}
		got := f.op(op.ID)
		if got.State != want || (want == team.RelayFailed && got.Reason != "remote_unreachable") {
			t.Errorf("%s: op = %+v, want %s", state, got, want)
		}
	}
}

// Void and fact in either order: the first to land ends the op, the other changes nothing (D10).
func TestForwardedVoid_ReverseArrivalWithTheFacts(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.clock.Add(commandExpiryMS)
	f.m.expireCommands()
	void := f.voidsOf()[0]
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1)) // the command had run after all
	if _, err := f.m.store.SettleCommand(void.ID, answerOf(void.ID, team.VoidOutcome{State: team.VoidUndone}), f.clock.Load(), remoteOutcomes{m: f.m}); err != nil {
		t.Fatal(err)
	}
	if got := f.op(op.ID); got.State != team.RelayDone {
		t.Fatalf("a late void rewrote the done op: %+v", got)
	}
	g, _ := fwdRelayFixture(t)
	op2 := g.relayForwarded(fwdOp)
	g.clock.Add(commandExpiryMS)
	g.m.expireCommands()
	void2 := g.voidsOf()[0]
	if _, err := g.m.store.SettleCommand(void2.ID, answerOf(void2.ID, team.VoidOutcome{State: team.VoidNotApplied}), g.clock.Load(), remoteOutcomes{m: g.m}); err != nil {
		t.Fatal(err)
	}
	g.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	if got := g.op(op2.ID); got.State != team.RelayFailed || got.Reason != "remote_unreachable" {
		t.Fatalf("a late moved rewrote the failed op: %+v", got)
	}
	if row := g.dumpMember("abc12"); row.Session != "sid-new" {
		t.Fatalf("the row must still move: %+v", row)
	}
}

// A void of an adopt or a spawn is not about a relay op: unchanged.
func TestForwardedVoid_AMalformedOutcomeSettlesNothing(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	f.clock.Add(commandExpiryMS)
	f.m.expireCommands()
	void := f.voidsOf()[0]
	for _, res := range []peersmod.CallResult{answerOf(void.ID, nil), answerOf(void.ID, team.VoidOutcome{State: "maybe"}), answerOf("other", team.VoidOutcome{State: team.VoidUndone})} {
		if settled, err := f.m.store.SettleCommand(void.ID, res, f.clock.Load(), remoteOutcomes{m: f.m}); err == nil || settled {
			t.Errorf("settled=%v err=%v for a malformed void answer", settled, err)
		}
	}
	if got := f.op(fwdOp); got.State != team.RelayForwarded {
		t.Fatalf("op = %+v", got)
	}
}

func TestForwardedVoid_TheEndWakesThePollAndTellsTheLeadOnce(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	f.clock.Add(commandExpiryMS)
	f.m.expireCommands()
	void := f.voidsOf()[0]
	if _, err := f.m.store.SettleCommand(void.ID, answerOf(void.ID, team.VoidOutcome{State: team.VoidUndone}), f.clock.Load(), remoteOutcomes{m: f.m}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
	if n := f.leadNotices()[0]; n != "[pdx team] member 接力失敗：air26/_rabc12（remote_unreachable）" {
		t.Fatalf("notice = %q", n)
	}
}

// ---- D11: unpairing ends the host's forwarded ops ----

// Mutation gate: leave them → the op stays forwarded and its session cannot be relayed again (red).
func TestForwardedUnpair_EndsTheHostsForwardedOpsAndOnlyThose(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	f.remoteRow("ghi56", "hostN", "mk3", rowActive)
	other := team.RelayOp{ID: "11111111-1111-4111-8111-0000000000aa", Kind: team.RelayKindMember, HostID: "hostN", SessionID: "sid-ghi56", Ref: "_rghi56", TeamID: uid(1),
		State: team.RelayForwarded, CreatedAt: f.clock.Load(), UpdatedAt: f.clock.Load()}
	if err := f.m.store.CreateRelayOp(other); err != nil {
		t.Fatal(err)
	}
	if err := f.m.unpairHost("hostM", "unpaired_by_peer"); err != nil {
		t.Fatal(err)
	}
	if got := f.op(op.ID); got.State != team.RelayFailed || got.Reason != "unpaired" {
		t.Fatalf("op = %+v, want failed/unpaired", got)
	}
	if got := f.op(other.ID); got.State != team.RelayForwarded {
		t.Fatalf("another host's op = %+v", got)
	}
	if open, found, _ := f.m.store.OpenRelayOpBySession("sid-abc12"); found {
		t.Fatalf("the session still has an open op: %+v", open)
	}
}

func TestForwardedUnpair_WakesThePollAndTellsTheLeadOnce(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.relayForwarded(fwdOp)
	if err := f.m.unpairHost("hostM", "unpaired"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(f.leadNotices()) == 1 })
	if err := f.m.unpairHost("hostM", "unpaired"); err != nil { // a second clean-up finds nothing to end
		t.Fatal(err)
	}
	time.Sleep(60 * time.Millisecond)
	if n := len(f.leadNotices()); n != 1 {
		t.Fatalf("%d notices, want 1", n)
	}
}

// A command in flight when the host is unpaired is dropped, and the facts that follow (the member host may still send them
// until it learns of the unpairing) cannot bring the op back.
func TestForwardedUnpair_ALateMovedDoesNotReviveTheOp(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op := f.relayForwarded(fwdOp)
	if err := f.m.unpairHost("hostM", "unpaired"); err != nil {
		t.Fatal(err)
	}
	if st := f.cmdState(f.relayCommands()[0].ID).State; st != cmdDropped {
		t.Fatalf("command = %s, want dropped", st)
	}
	f.postFact(memberPrincipal(), movedOf(fwdOp, factUUID1))
	if got := f.op(op.ID); got.State != team.RelayFailed || got.Reason != "unpaired" {
		t.Fatalf("op = %+v", got)
	}
}
