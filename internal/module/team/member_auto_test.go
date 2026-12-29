package teammod

import (
	"net/http"
	"strings"
	"testing"
)

// relay.member_auto (spec 2026-10-24 member-relay-switch §2) is retired: these tests hold that, with the switch on in the
// fixture's fake reader, the daemon still does nothing automatic for a member, and that a lead can relay one.

func (f *fixture) memberAuto(on bool) {
	sw := fakeAllOn
	sw.MemberAuto = on
	f.switches.set(sw)
}

func TestMemberAuto_HelloNeverAdvertisesIdleIntercept(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	code, h, body := f.hello("sid-1") // fakeAllOn: member_auto is on
	if code != http.StatusOK || h.Role != "member" {
		t.Fatalf("on: %d %s, want role member and no idle_intercept", code, body)
	}
	if strings.Contains(string(body), "idle_intercept") {
		t.Fatalf("on: the field is on the wire: %s", body)
	}
	if h.SelfRelay == "" {
		t.Fatalf("hello lost self_relay: %s", body)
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
	f.advance(int64(41) * 60_000)
	f.livenessTick()
	f.livenessTick()
	if n := len(f.sender.calls()); n != 0 {
		t.Fatalf("%d notices on a tick, want 0: %+v", n, f.sender.calls())
	}
}
