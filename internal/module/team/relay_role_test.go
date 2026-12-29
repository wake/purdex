package teammod

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// makeMember makes sid an active member of live team uid(9), led by sid-2.
func (f *fixture) makeMember(sid string) {
	f.t.Helper()
	seedTeam(f.t, f.m.store, uid(9), "sid-2", f.clock.Load())
	seedMember(f.t, f.m.store, "op-1", uid(9), sid, f.clock.Load())
}

// postDecode posts body to path and decodes a 200 answer into T.
func postDecode[T any](f *fixture, path string, body any) (int, T, []byte) {
	f.t.Helper()
	var out T
	code, raw := f.do(http.MethodPost, path, body)
	if err := json.Unmarshal(raw, &out); code == http.StatusOK && err != nil {
		f.t.Fatalf("decode %s: %v; body=%s", path, err, raw)
	}
	return code, out, raw
}

func (f *fixture) hello(sid string) (int, team.RelayHelloResponse, []byte) {
	return postDecode[team.RelayHelloResponse](f, "/api/relay/hello", team.RelayHelloRequest{SessionID: sid, ModVersion: "1", Agent: "cc"})
}

// Hello answers the role, and self_relay off for a member and for its lead alike.
// Mutation gate: relayRole back to "none" → red.
func TestRelayHello_MemberAnswersSelfRelayOff(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	if code, h, body := f.hello("sid-1"); code != http.StatusOK || !h.OK || h.Role != "member" || h.SelfRelay != "off" {
		t.Fatalf("member hello: %d %s, want role member, self_relay off", code, body)
	}
	if code, h, body := f.hello("sid-2"); code != http.StatusOK || h.Role != "lead" || h.SelfRelay != "off" {
		t.Fatalf("the team's lead: %d %s, want role lead, off", code, body)
	}
}

// Spec §8.1 / §14: a member's self-relay begin is 409 member_relay_is_leads
// (exit 13), and nothing is opened — no op, no
// approval row, no event, no id minted. Mutation gate: relayRole back to
// "none" → red (begin answers 201, or self_relay_off).
func TestRelayBegin_MemberIsRefused(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	code, body := f.do(http.MethodPost, "/api/relay/begin", beginReq("sid-1"))
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrMemberRelayIsLeads {
		t.Fatalf("member begin: %d %s, want 409 %s", code, body, team.ErrMemberRelayIsLeads)
	}
	if active, _ := f.m.store.ListActiveRelayOps(); len(active) != 0 {
		t.Fatalf("active ops after refused begins = %+v", active)
	}
	if open, _ := f.m.store.ListOpen(); len(open) != 0 {
		t.Fatalf("open approvals after refused begins = %+v", open)
	}
	if n := len(f.events()); n != 0 {
		t.Fatalf("%d events after refused begins", n)
	}
	// The person's /relay in the lead's session gets the first ids, so the
	// refusal minted none.
	if out := f.personOpened("sid-2"); out.Op.ID != rid(1) || out.RequestID != rid(2) {
		t.Fatalf("lead begin = %+v, want op %s request %s", out, rid(1), rid(2))
	}
}

// D4: when its team ends, a member (and its lead) is an ordinary session
// again — role none.
func TestRelayRole_MemberOfAnEndedTeamIsNone(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	if ended, err := f.m.store.EndTeam(uid(9), "sid-2", team.TeamEndLeadGone, f.clock.Load()); err != nil || !ended {
		t.Fatalf("end: ended=%v err=%v", ended, err)
	}
	if code, h, body := f.hello("sid-1"); code != http.StatusOK || h.Role != "none" || h.SelfRelay != "off" {
		t.Fatalf("member of an ended team: %d %s, want role none, off", code, body)
	}
	if code, h, body := f.hello("sid-2"); code != http.StatusOK || h.Role != "none" {
		t.Fatalf("lead of an ended team: %d %s, want role none", code, body)
	}
}

// Spec §6.2 member_cannot_lead (no nested teams in v1): an active member of
// a live team asking for lead is 409 member_cannot_lead (exit 13), and
// nothing is stored or broadcast. Once its team has ended it may ask (D4).
func TestCreate_MemberCannotLead(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	code, body := f.do(http.MethodPost, "/api/team/approvals", f.createReq(uid(1)))
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrMemberCannotLead || e.Approval != nil {
		t.Fatalf("member asks for lead: %d %s, want 409 %s", code, body, team.ErrMemberCannotLead)
	}
	if _, ok, _ := f.m.store.Get(uid(1)); ok || len(f.events()) != 0 {
		t.Fatalf("member_cannot_lead stored the request (%v) or sent an event", ok)
	}
	if ended, err := f.m.store.EndTeam(uid(9), "sid-2", team.TeamEndLeadGone, f.clock.Load()); err != nil || !ended {
		t.Fatalf("end: ended=%v err=%v", ended, err)
	}
	f.create(uid(1)) // a member of an ended team is an ordinary session
}

// P4-3 review H1: the approve re-checks the member rule in its own
// transaction. An origin that became an active member after it asked gets
// 409 member_cannot_lead without an approval; the row stays open, no team.
func TestDecide_MemberCannotLeadAtApprove(t *testing.T) {
	f := newFixture(t)
	f.create(uid(1))
	f.makeMember("sid-1")
	f.events()
	code, body := f.do(http.MethodPost, "/api/team/approvals/"+uid(1)+"/decide", appApprove(nil))
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrMemberCannotLead || e.Approval != nil {
		t.Fatalf("approve of a new member: %d %s, want 409 %s", code, body, team.ErrMemberCannotLead)
	}
	if a, _, _ := f.m.store.Get(uid(1)); a.State != team.StateOpen {
		t.Fatalf("row = %s, want open", a.State)
	}
	if _, ok := getTeam(t, f.m.store, uid(1)); ok || len(f.events()) != 0 {
		t.Fatalf("team made=%v or an event was sent", ok)
	}
}

// H2, the op paths: an approved row whose op was not moved yet (afterClose
// missed it) is reconciled at boot, and a member's op is cancelled, not claimed.
func TestReconcile_ANewMembersApprovedRowDoesNotClaim(t *testing.T) {
	f := newFixture(t)
	out := f.seedSelfCard(beginReq("sid-1"))
	if _, won, err := f.m.store.CloseIfOpen(out.RequestID, Close{State: team.StateApproved, DecidedAt: 1}); err != nil || !won {
		t.Fatalf("approve in the store: won=%v err=%v", won, err)
	}
	f.makeMember("sid-1")
	f.m.reconcileRelays()
	if op := f.op(out.Op.ID); op.State != team.RelayCancelled || op.Reason != team.ErrMemberRelayIsLeads {
		t.Fatalf("op = %s (%s), want cancelled (%s)", op.State, op.Reason, team.ErrMemberRelayIsLeads)
	}
}

// Plan v3 deviation 12: a role that cannot be read is a 500 on hello
// and begin, never "none" (fail closed, spec §8.7 (d)). The role read is
// the only store read before hello and begin answer: a role read that swallowed the error would answer 200 / 409 here.
func TestRelayRole_StoreErrorIs500(t *testing.T) {
	for _, table := range []string{"teams", "team_members"} {
		t.Run(table, func(t *testing.T) {
			f := newFixture(t)
			if _, err := f.m.store.db.Exec(`DROP TABLE ` + table); err != nil {
				t.Fatal(err)
			}
			check := func(what string, code int, body []byte) {
				t.Helper()
				if e := decodeErr(t, body); code != http.StatusInternalServerError || e.Error != errStorage {
					t.Fatalf("%s with an unreadable role: %d %s, want 500 %s", what, code, body, errStorage)
				}
			}
			code, _, body := f.hello("sid-1")
			check("hello", code, body)
			code, body = f.do(http.MethodPost, "/api/relay/begin", beginReq("sid-1"))
			check("begin", code, body)
			if active, _ := f.m.store.ListActiveRelayOps(); len(active) != 0 {
				t.Fatalf("begin opened an op: %+v", active)
			}
		})
	}
}
