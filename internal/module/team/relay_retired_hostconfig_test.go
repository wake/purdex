package teammod

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/team"
)

// retiredHostConfig puts the REAL hostconfig module behind the fixture's readers (the switches, the prompts, the compaction row)
// and PUTs every auto relay switch ON, the way an older Mac App still can. Every other team test reads a faked
// reader, so none of them can tell whether the pin in hostconfig reaches the team module. It returns the module's database file.
func retiredHostConfig(t *testing.T, f *fixture) string {
	t.Helper()
	dir := t.TempDir()
	hc := hostconfig.New()
	if err := hc.Init(core.New(core.CoreDeps{Config: &config.Config{DataDir: dir}})); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = hc.Stop(context.Background()) })
	f.m.switches, f.m.prompts, f.m.compaction = hc, hc, hc
	mux := http.NewServeMux()
	hc.RegisterRoutes(mux)
	for path, items := range map[string]string{
		"/api/hostconfig/relay": `{"self_solo":true,"self_lead":true,"member_auto":true}`,
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, path, strings.NewReader(`{"items":`+items+`,"baseRevision":0}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("PUT %s: %d %s", path, rec.Code, rec.Body.String())
		}
	}
	return filepath.Join(dir, "host_config.db")
}

// Phase 10 D3: a stored relay row that no longer decodes stops neither a person's /relay, nor hello, nor the compaction settings
// of a lead or an ordinary session: the team module does not read the self switches. Only member_auto still reads the row.
// Mutation gate: read RelaySwitches() in handleRelayBegin, handleRelayHello or for a non-member's compaction view -> red.
func TestRetiredHostConfig_ABrokenRelayRowStopsNothing(t *testing.T) {
	broken := func(t *testing.T, member bool) *fixture {
		f := newFixture(t)
		db, err := sql.Open("sqlite", retiredHostConfig(t, f))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.Exec(`UPDATE host_config SET value = '{"member_auto":"no"}' WHERE key = ?`, hostconfig.KeyRelay); err != nil { // PUT refuses it
			t.Fatal(err)
		}
		if _, err := f.m.switches.RelaySwitches(); err == nil {
			t.Fatal("the relay row still reads: this test proves nothing")
		}
		if member {
			f.makeMember("sid-1") // led by sid-2
		}
		return f
	}
	refused := func(t *testing.T, f *fixture, r team.RelayBeginRequest, want string) {
		t.Helper()
		if code, body := f.do(http.MethodPost, "/api/relay/begin", r); code != http.StatusConflict || decodeErr(t, body).Error != want {
			t.Errorf("begin without a person token (manual=%v): %d %s, want 409 %s", r.Manual, code, body, want)
		}
	}
	helloOff := func(t *testing.T, f *fixture, sid, role string) {
		t.Helper()
		if code, h, body := f.hello(sid); code != http.StatusOK || h.Role != role || h.SelfRelay != "off" {
			t.Errorf("hello %s: %d %s, want role %s, self_relay off", sid, code, body, role)
		}
	}
	managed := func(t *testing.T, f *fixture, sid string) {
		t.Helper()
		if code, v, raw := f.compactionGet(sid); code != http.StatusOK || !v.Effective.Managed {
			t.Errorf("the App's compaction GET of %s: %d %s, want 200 managed", sid, code, raw)
		}
	}
	modHasCompaction := func(t *testing.T, f *fixture, sid string, want bool) {
		t.Helper()
		if got, err := (modReader{m: f.m}).ModTeamRead(sid); err != nil || (got.Compaction != nil) != want {
			t.Errorf("mod read of %s = %+v (%v), want compaction present = %v", sid, got, err, want)
		}
	}
	t.Run("an ordinary session", func(t *testing.T) {
		f := broken(t, false)
		helloOff(t, f, "sid-1", "none")
		managed(t, f, "sid-1")
		modHasCompaction(t, f, "sid-1", true)
		refused(t, f, beginReq("sid-1"), team.ErrSelfRelayOff)
		f.approvedByPerson(f.personOpened("sid-1"))
	})
	t.Run("a member and its lead", func(t *testing.T) {
		f := broken(t, true)
		helloOff(t, f, "sid-1", "member")
		helloOff(t, f, "sid-2", "lead")
		managed(t, f, "sid-2")
		modHasCompaction(t, f, "sid-2", true)
		managed(t, f, "sid-1")                 // as before: the App reads member_auto as off
		modHasCompaction(t, f, "sid-1", false) // as before: the mod keeps its last value
		refused(t, f, beginReq("sid-1"), team.ErrMemberRelayIsLeads)
		refused(t, f, manualReq("sid-1"), team.ErrSelfRelayOff)
		refused(t, f, beginReq("sid-2"), team.ErrSelfRelayOff)
		f.approvedByPerson(f.personOpened("sid-1"))
	})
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
	if code != http.StatusOK || h.SelfRelay != "off" || strings.Contains(string(body), "idle_intercept") {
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
			f := gateFixture(t, true, pool)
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

// Phase 5 N1(a): hello carries no idle numbers any more, and (7b-1a) no threshold or growth either.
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
		if _, ok := raw[k]; ok {
			t.Fatalf("hello still carries %q: %s", k, body)
		}
	}
}

// Phase 5 N1(b): an older mod's idle (or half, or re-asked) begin without a person token is 409 self_relay_off. The body is raw JSON:
// the fields are gone from the wire (phase 10-3) and one the daemon does not know is ignored, never a 400.
// Mutation gate: DisallowUnknownFields in decodeBody → 400 (red).
func TestRetiredHostConfig_AnOlderModsIdleBeginIsRefused(t *testing.T) {
	f := newFixture(t)
	retiredHostConfig(t, f)
	code, body := f.do(http.MethodPost, "/api/relay/begin", `{"session_id":"sid-1","self":true,"used_percentage":72.4,"window":200000,
		"reason":"idle","idle_minutes":40,"half":true,"reask_id":"7c1f0c52-6f35-4a39-9f39-0a5b3f6f2d11"}`)
	if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
		t.Fatalf("idle begin: %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
	}
}
