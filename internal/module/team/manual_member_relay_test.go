package teammod

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
)

// MR-1 (member relay spec v2, U-M1, D1–D3): a person's /relay in a LOCAL member's session is always let through, on the
// ordinary session's path. `manual` is the begin's property, stored in the row's payload; every gate reads it from the
// row. Without it everything stays as before.

func manualReq(sid string) team.RelayBeginRequest {
	r := beginReq(sid)
	r.Manual = true
	return r
}

func (f *fixture) beginManual(sid string) (int, []byte) {
	f.t.Helper()
	return f.do(http.MethodPost, "/api/relay/begin", manualReq(sid))
}

func selfPayloadOf(t *testing.T, f *fixture, rid string) team.SelfRelayPayload {
	t.Helper()
	a, ok, err := f.m.store.Get(rid)
	if err != nil || !ok {
		t.Fatalf("row %s: ok=%v err=%v", rid, ok, err)
	}
	var sp team.SelfRelayPayload
	if err := json.Unmarshal(a.Payload, &sp); err != nil {
		t.Fatal(err)
	}
	return sp
}

// The member cannot lift the pause (`/relay on` is refused), and the pause is about relays the mod starts: a person's
// /relay ignores it. Mutation gate: honour the pause for manual → 409 self_relay_paused (red).
func TestManualBegin_AMembersPauseIsIgnored(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	if err := f.m.store.SetSelfRelayPaused("sid-1", true, f.clock.Load()); err != nil {
		t.Fatal(err)
	}
	f.approvedByPerson(f.personOpened("sid-1"))
}

// Begin's re-check under createMu: a session that became a member since the first check is let through, and one that is by then
// being killed is refused. Mutation gates: refuse every member at the re-check → the first is refused (red); drop
// manualMemberAllowed from it → the second answers member_relay_is_leads from the store (red).
func TestManualBegin_TheRecheckUnderCreateMuLetsAManualOneThrough(t *testing.T) {
	f := newFixture(t)
	f.m.afterOpenCheck = func(string) { f.makeMember("sid-1") }
	f.approvedByPerson(f.personOpened("sid-1"))

	g := newFixture(t)
	g.m.afterOpenCheck = func(string) {
		g.makeMember("sid-1")
		if err := g.m.store.SetMemberState("op-1", team.MemberKilling, g.clock.Load()); err != nil {
			t.Fatal(err)
		}
	}
	code, body := g.beginPerson("sid-1", g.mintPerson("sid-1", team.PersonCmdRelay).Token)
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrRelayUnsupported {
		t.Fatalf("killing since the check: %d %s, want 409 %s", code, body, team.ErrRelayUnsupported)
	}
	if n := g.opCount(); n != 0 {
		t.Fatalf("%d op(s) opened", n)
	}
}

// A remote member's manual begin is let through like a local one (MR-2). Mutation gate: refuse remote members at begin → red.
func TestManualBegin_ARemoteMemberIsLetThrough(t *testing.T) {
	f := newFixture(t)
	seedRemote(t, f.m.store, "mk-1", "sid-1", f.clock.Load())
	f.approvedByPerson(f.personOpened("sid-1"))
	if active, _ := f.m.store.ListActiveRelayOps(); len(active) != 1 {
		t.Fatalf("ops = %+v, want one", active)
	}
}

// A begin without a person token is not a replay either: the request_id of a relay an older daemon opened answers the same 409
// as any other, and the old card stays as it was. Mutation gate: let replayOfBegin answer without a token -> 201 (red);
// drop sp.Person from sameBeginPayload -> the person's begin answers 201 with the old op (red).
func TestBeginReplay_WithoutAPersonTokenIsSelfRelayOff(t *testing.T) {
	for name, manual := range map[string]bool{"an automatic one": false, "a manual one": true} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			r := beginReq("sid-1")
			r.Manual, r.RequestID = manual, uid(5)
			card := f.seedSelfCard(r)
			code, body := f.do(http.MethodPost, "/api/relay/begin", r)
			if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
				t.Fatalf("replay = %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
			}
			if a, op := f.row(card.RequestID), f.op(card.Op.ID); a.State != team.StateOpen || op.State != team.RelayAwaitingApproval {
				t.Fatalf("card = %s, op = %s, want open / awaiting_approval", a.State, op.State)
			}
			// Nor is it the person's to replay: the same id with a token is another request.
			r.Manual, r.PersonToken = true, f.mintPerson("sid-1", team.PersonCmdRelay).Token
			if code, body := f.do(http.MethodPost, "/api/relay/begin", r); code != http.StatusConflict || decodeErr(t, body).Error != team.ErrBadRequest {
				t.Fatalf("the person's begin with that id = %d %s, want 409 %s", code, body, team.ErrBadRequest)
			}
		})
	}
}

// The op paths: an approved manual row whose op was not moved yet (afterClose missed it) is reconciled — claimed for a
// local member and for a remote one. Mutation gate: closedRowReport cancelling every member → red.
func TestManualReconcile_AnApprovedManualRowIsClaimedForAMember(t *testing.T) {
	for _, remote := range []bool{false, true} {
		f := newFixture(t)
		out := f.seedSelfCard(manualReq("sid-1"))
		if _, won, err := f.m.store.CloseIfOpen(out.RequestID, Close{State: team.StateApproved, DecidedAt: 1}); err != nil || !won {
			t.Fatalf("approve in the store: won=%v err=%v", won, err)
		}
		if remote {
			seedRemote(t, f.m.store, "mk-1", "sid-1", f.clock.Load())
		} else {
			f.makeMember("sid-1")
		}
		f.m.reconcileRelays()
		op := f.op(out.Op.ID)
		if op.State != team.RelayClaimed {
			t.Fatalf("remote=%v: op = %s (%s), want claimed", remote, op.State, op.Reason)
		}
	}
}

// D3: the cleared that moves a member row stamps that row's team on the self op, in the same transaction. A lead's
// self op is not stamped. Mutation gate: no stamp → red.
func TestRelayStore_ClearedStampsTheMembersTeamOnTheSelfOp(t *testing.T) {
	s := openTestStore(t)
	seedTeam(t, s, "team-1", "L1", 1000)
	m1 := seedMember(t, s, "sp-1", "team-1", "M1", 1000)

	claimedOp(t, s, "op-m", "M1", m1.Ref)
	mustReport(t, s, "op-m", RelayReport{State: team.RelayCleared, NewSessionID: "M2", NewRef: "_mmm222", At: 6000})
	if op, _, _ := s.GetRelayOp("op-m"); op.TeamID != "team-1" {
		t.Fatalf("member's self op team_id = %q, want team-1", op.TeamID)
	}

	claimedOp(t, s, "op-l", "L1", "_abc123")
	mustReport(t, s, "op-l", RelayReport{State: team.RelayCleared, NewSessionID: "L2", NewRef: "_lll222", At: 7000})
	if op, _, _ := s.GetRelayOp("op-l"); op.TeamID != "" {
		t.Fatalf("a lead's self op team_id = %q, want empty", op.TeamID)
	}
}

// D3: the lead is told at done, only for a self op that has a team (only a manual member relay reaches cleared as a
// member). Mutation gates: outcomeNoticeAsync still skipping self ops → nothing sent (red); the done text not the
// manual one → red; failed/cancelled announced → red; a self op without a team (the lead's own) announced → red.
func TestManualNotice_TheLeadHearsAboutAManualMemberRelay(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1") // team uid(9), lead sid-2
	op := team.RelayOp{ID: "op-1", Kind: team.RelayKindSelf, SessionID: "sid-1", Ref: "_abc123", NewSessionID: "sid-1b", NewRef: "_new111", TeamID: uid(9), State: team.RelayDone}
	f.m.outcomeNoticeAsync(op)
	waitFor(t, func() bool { return len(f.sender.calls()) == 1 })
	want := "[pdx team] member 由使用者手動接力：_abc123 → _new111"
	if got := f.sender.calls()[0].Text; got != want {
		t.Fatalf("notice = %q, want %q", got, want)
	}

	for _, st := range []team.RelayState{team.RelayFailed, team.RelayCancelled} {
		bad := op
		bad.State = st
		f.m.outcomeNoticeAsync(bad)
	}
	noTeam := op
	noTeam.TeamID = ""
	f.m.outcomeNoticeAsync(noTeam)
	time.Sleep(50 * time.Millisecond)
	if n := len(f.sender.calls()); n != 1 {
		t.Fatalf("%d notices, want exactly the one: a failed/cancelled manual relay and a lead's own self op say nothing", n)
	}
	if strings.Contains(f.sender.calls()[0].Text, "接力完成") {
		t.Fatal("the generic member text was sent for a manual relay")
	}
}
