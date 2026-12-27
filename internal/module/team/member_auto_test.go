package teammod

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/team"
)

// relay.member_auto (spec 2026-10-24 member-relay-switch §2): off, the daemon does none of the five automatic things for a
// member of this host. Every test flips the switch through the fixture's fake reader, as the host config would.

func (f *fixture) memberAuto(on bool) {
	sw := fakeAllOn
	sw.MemberAuto = on
	f.switches.set(sw)
}

func TestMemberAuto_HelloNeverAdvertisesIdleIntercept(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	code, h, body := f.hello("sid-1") // fakeAllOn: member_auto is on
	if code != http.StatusOK || h.Role != "member" || h.IdleIntercept != 0 {
		t.Fatalf("on: %d %s, want role member and no idle_intercept", code, body)
	}
	if strings.Contains(string(body), "idle_intercept") {
		t.Fatalf("on: the field is on the wire: %s", body)
	}
	if h.Threshold != team.RelayThresholdPct || h.MinGrowth != team.RelayMinGrowth || h.IdleMinutes != team.RelayIdleMinutes || h.IdleThreshold != team.RelayIdleThresholdPct {
		t.Fatalf("hello numbers = %+v", h)
	}
}

// An unreadable switch is off for the automatic help (fail closed), and it is logged once, not on every call.
func TestMemberAuto_UnreadableSwitchIsLoggedOnce(t *testing.T) {
	f := newFixture(t)
	logs := f.logs()
	f.switches.mu.Lock()
	f.switches.sw, f.switches.err = hostconfig.RelaySwitches{}, errors.New("store down")
	f.switches.mu.Unlock()
	for i := 0; i < 3; i++ {
		if f.m.memberAutoOn() {
			t.Fatal("memberAutoOn with an unreadable switch = true")
		}
	}
	n := 0
	for _, l := range logs() {
		if strings.Contains(l, "member_auto") {
			n++
		}
	}
	if n > 1 {
		t.Fatalf("%d member_auto log lines for one unchanged error, want at most 1", n)
	}
}

func TestMemberAuto_MemberAutoOnIsTrueWithNoReader(t *testing.T) {
	f := newFixture(t)
	f.m.switches = nil
	if !f.m.memberAutoOn() {
		t.Fatal("memberAutoOn with no reader = false, want true")
	}
}

// The lead's own `pdx relay _<ref>` is a person's request: the switch does not touch it.
func TestMemberAuto_LeadCanStillRelayAMember(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("9")
	f.memberAuto(false)
	if code, _, ae := f.createRelay(rid(1030), "/tmp/10.sock", "_mem001"); code != http.StatusOK && code != http.StatusCreated {
		t.Fatalf("lead relay while off: %d %+v", code, ae)
	}
}

// A member that is idle at 80 % tells its lead nothing on a tick, however long it has been idle: the 70 % and idle notices are gone.
func TestMemberAuto_TickSendsNoUsageOrIdleNotice(t *testing.T) {
	f := noticeFixture(t) // fakeAllOn: member_auto is on
	f.usage.setPct("sid-ma", 80)
	f.usage.setStatus("tm-op-a", "idle")
	f.livenessTick()
	f.advance(int64(team.RelayIdleMinutes+1) * 60_000)
	f.livenessTick()
	f.livenessTick()
	if n := len(f.sender.calls()); n != 0 {
		t.Fatalf("%d notices on a tick, want 0: %+v", n, f.sender.calls())
	}
}

// POST /api/relay/ask is a fixed refusal now: a member of this host (local or remote) is told relay_unsupported, anyone else
// not_member, a bad request_id is 400, and nothing is written or sent.
func (f *fixture) postAsk(reqID, sid string, pct int) (int, team.RelayAskResponse, team.APIError) {
	f.t.Helper()
	code, body := f.do(http.MethodPost, "/api/relay/ask", team.RelayAskRequest{RequestID: reqID, SessionID: sid, UsedPct: pct, Window: 1000000})
	var resp team.RelayAskResponse
	var ae team.APIError
	if code == http.StatusOK {
		if err := json.Unmarshal(body, &resp); err != nil {
			f.t.Fatal(err)
		}
	} else {
		ae = decodeErr(f.t, body)
	}
	return code, resp, ae
}

func (f *fixture) wantNothingWrittenOrSent(what string) {
	f.t.Helper()
	for _, tbl := range []string{"relay_asks", "team_facts", "relay_ops"} {
		if n := f.count(`SELECT COUNT(*) FROM ` + tbl); n != 0 {
			f.t.Fatalf("%s: %d rows in %s", what, n, tbl)
		}
	}
	if c := f.sender.calls(); len(c) != 0 {
		f.t.Fatalf("%s: messages sent: %+v", what, c)
	}
}

func TestMemberAuto_AskIsAFixedRefusal(t *testing.T) {
	f := gateFixture(t, true, true, 0) // unattended on, member_auto on (fakeAllOn)
	for _, tc := range []struct {
		name, sid string
		want      int
		wantErr   string
	}{
		{"a local member", "sid-m1", http.StatusConflict, team.ErrRelayUnsupported},
		{"nobody", "sid-nobody", http.StatusConflict, team.ErrNotMember},
		{"the lead", "sid-1", http.StatusConflict, team.ErrNotMember},
	} {
		code, _, ae := f.postAsk(rid(1100), tc.sid, 71)
		if code != tc.want || ae.Error != tc.wantErr {
			t.Fatalf("%s: %d %+v, want %d %s", tc.name, code, ae, tc.want, tc.wantErr)
		}
	}
	if code, _, ae := f.postAsk("not-a-uuid", "sid-m1", 71); code != http.StatusBadRequest || ae.Error != team.ErrBadRequest {
		t.Fatalf("bad request_id: %d %+v", code, ae)
	}
	f.wantNothingWrittenOrSent("local asks")
}

func TestMemberAuto_AskOfARemoteMemberIsRefusedWithoutReadingTheLeadHost(t *testing.T) {
	f, fc := remoteAskFixture(t)
	f.unatt.set(true)
	code, _, ae := f.postAsk(rid(1101), "sid-1", 71)
	if code != http.StatusConflict || ae.Error != team.ErrRelayUnsupported {
		t.Fatalf("remote ask: %d %+v", code, ae)
	}
	if fc.capsAsked() != 0 {
		t.Fatalf("%d capability reads, want 0", fc.capsAsked())
	}
	f.wantNothingWrittenOrSent("remote ask")
}

// An ask left open by an older daemon is nobody's to retry, notify or accept any more: a tick sends nothing and opens no op.
func TestMemberAuto_TickLeavesAnOldOpenAskAlone(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("3")
	f.unatt.set(true)
	now := f.clock.Load()
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at)
		VALUES (?, ?, 'op-m1', 'sid-m1', 72, 1000000, 'open', ?, ?)`, rid(1102), uid(1), now, now+team.RelayAskHoldS*1000); err != nil {
		t.Fatal(err)
	}
	f.livenessTick()
	f.livenessTick()
	time.Sleep(100 * time.Millisecond)
	if c := f.sender.calls(); len(c) != 0 {
		t.Fatalf("messages sent: %+v", c)
	}
	if n := countRelayOps(t, f); n != 0 {
		t.Fatalf("%d relay ops", n)
	}
}
