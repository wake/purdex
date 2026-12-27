package teammod

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/team"
)

// retiredHostConfig puts the REAL hostconfig module behind the fixture's three readers (the switches, the prompts and the quota rule)
// and PUTs every auto relay switch and the quota rule ON, the way an older Mac App still can. Every other team test reads a faked
// reader, so none of them can tell whether the pin in hostconfig reaches the team module.
func retiredHostConfig(t *testing.T, f *fixture) {
	t.Helper()
	hc := hostconfig.New()
	if err := hc.Init(core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir()}})); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = hc.Stop(context.Background()) })
	f.m.switches, f.m.prompts = hc, hc
	mux := http.NewServeMux()
	hc.RegisterRoutes(mux)
	for path, items := range map[string]string{
		"/api/hostconfig/relay":       `{"self_solo":true,"self_lead":true,"member_auto":true}`,
		"/api/hostconfig/relay_quota": `{"rule":true}`,
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, path, strings.NewReader(`{"items":`+items+`,"baseRevision":0}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("PUT %s: %d %s", path, rec.Code, rec.Body.String())
		}
	}
}

// A session's own begin is refused, a person's still goes through, hello says off with no intercept flag, and the compaction view is managed.
func TestRetiredHostConfig_SoloBeginHelloAndCompaction(t *testing.T) {
	f := newFixture(t)
	retiredHostConfig(t, f)

	code, body := f.beginRaw("sid-1")
	if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
		t.Fatalf("begin without a person token: %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
	}

	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	if code, body := f.beginPerson("sid-1", tok.Token); code != http.StatusCreated {
		t.Fatalf("person begin: %d %s, want it approved as before", code, body)
	}

	code, h, body := f.hello("sid-2")
	if code != http.StatusOK || h.SelfRelay != "off" || h.IdleIntercept != 0 || strings.Contains(string(body), "idle_intercept") {
		t.Fatalf("hello: %d %s, want self_relay off and no idle_intercept", code, body)
	}

	v, err := f.m.compactionView("sid-2")
	if err != nil || !v.Effective.Managed {
		t.Fatalf("compaction view = %+v err=%v, want managed", v, err)
	}
}

// Unattended on: a lead's relay of a member neither spends the pool nor opens a card (spec §2.1), with the pool empty
// (nothing to gate on) and with 2 left (the quota rule, PUT on, would have spent one).
func TestRetiredHostConfig_LeadRelayOfALocalMemberIsNotGated(t *testing.T) {
	for _, pool := range []int{0, 2} {
		t.Run(fmt.Sprintf("pool %d", pool), func(t *testing.T) {
			f := gateFixture(t, true, true, pool)
			retiredHostConfig(t, f)
			f.streamOf()

			code, op, ae := f.createRelay(rid(410), "/tmp/10.sock", "_mem001")
			if code != http.StatusCreated || op.State != team.RelayRequested {
				t.Fatalf("relay: %d %+v %+v, want 201 requested", code, op, ae)
			}
			if f.rowCount("member_relay") != 0 || f.poolLeft("sid-1") != pool {
				t.Fatalf("cards %d, pool %d: want 0, %d", f.rowCount("member_relay"), f.poolLeft("sid-1"), pool)
			}
		})
	}
}

func TestRetiredHostConfig_LeadRelayOfARemoteMemberIsNotGated(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	retiredHostConfig(t, f)
	f.unatt.set(true)
	f.setPool("sid-1", 0)

	op := f.relayForwarded(fwdOp)
	if op.State != team.RelayForwarded && op.State != team.RelayRequested {
		t.Fatalf("op = %+v, want it past the card (forwarded), not awaiting approval", op)
	}
	if f.rowCount("member_relay") != 0 || f.poolLeft("sid-1") != 0 {
		t.Fatalf("cards %d, pool %d: want 0, 0", f.rowCount("member_relay"), f.poolLeft("sid-1"))
	}
}

// Phase 5 N1(a): hello carries no idle numbers any more; the threshold and the growth stay. Red while the daemon still sends them.
func TestRetiredHostConfig_HelloHasNoIdleNumbers(t *testing.T) {
	f := newFixture(t)
	retiredHostConfig(t, f)
	code, _, body := f.hello("sid-2")
	if code != http.StatusOK {
		t.Fatalf("hello: %d %s", code, body)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"idle_minutes", "idle_threshold"} {
		if _, ok := raw[k]; ok {
			t.Fatalf("hello still carries %q: %s", k, body)
		}
	}
	for _, k := range []string{"threshold", "min_growth"} {
		if _, ok := raw[k]; !ok {
			t.Fatalf("hello lost %q: %s", k, body)
		}
	}
}

// Phase 5 N1(b): an older mod's idle (and half) begin without a person token is 409 self_relay_off on a pinned host, before and after.
func TestRetiredHostConfig_AnOlderModsIdleBeginIsRefused(t *testing.T) {
	for _, half := range []bool{false, true} {
		f := newFixture(t)
		retiredHostConfig(t, f)
		r := beginReq("sid-1")
		r.Reason, r.IdleMinutes, r.Half = team.RelayBeginReasonIdle, 40, half
		code, body := f.do(http.MethodPost, "/api/relay/begin", r)
		if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
			t.Fatalf("idle begin (half=%v): %d %s, want 409 %s", half, code, body, team.ErrSelfRelayOff)
		}
	}
}

// A stored relay_quota rule (an older Mac App can still PUT it) is never read: with unattended on, a person's /relay and a begin
// behave as with it off, and the quota row stays as it was. Nothing in the daemon reads the rule any more (7-2b-2), so this
// guards against reading it again.
func TestRetiredHostConfig_AStoredQuotaRuleChangesNothing(t *testing.T) {
	f := newFixture(t)
	retiredHostConfig(t, f)
	f.unatt.set(true)
	f.setQuota("sid-1", 0)

	code, body := f.beginRaw("sid-1")
	if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
		t.Fatalf("begin: %d %s, want 409 %s as with the rule off", code, body, team.ErrSelfRelayOff)
	}
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	if code, body := f.beginPerson("sid-1", tok.Token); code != http.StatusCreated {
		t.Fatalf("person begin: %d %s, want 201", code, body)
	}
	if n := f.selfLeft("sid-1"); n != 0 {
		t.Fatalf("self_left %d, want 0 untouched", n)
	}
}
