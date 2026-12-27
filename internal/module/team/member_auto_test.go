package teammod

import (
	"errors"
	"net/http"
	"strings"
	"testing"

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
