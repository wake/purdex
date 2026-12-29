package teammod

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"testing"

	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/team"
)

// The mod read carries exactly compactionView's Effective.
func TestModReader_CarriesTheEffectiveCompaction(t *testing.T) {
	f := newFixture(t)
	f.compact.d = hostconfig.CompactionDefaults{
		Solo: hostconfig.CompactionSet{Auto: true, Threshold: 33, Idle: false},
		Team: hostconfig.CompactionSet{Auto: true, Threshold: 80, Idle: true},
	}
	sid := "sid-lead"
	seedTeam(t, f.m.store, uid(9), sid, f.clock.Load())
	got, err := modReader{m: f.m}.ModTeamRead(sid)
	if err != nil {
		t.Fatal(err)
	}
	if got.Role != team.SeatLead || got.Compaction == nil {
		t.Fatalf("got %+v", got)
	}
	if want := f.view(sid).Effective; !reflect.DeepEqual(*got.Compaction, want) {
		t.Fatalf("compaction %+v, want %+v", *got.Compaction, want)
	}
}

// When the effective settings cannot be read the answer has no compaction (the mod keeps its last value); role stays.
func TestModReader_HostRowUnreadableMeansNoCompactionButAppKeepsDefaults(t *testing.T) {
	f := newFixture(t)
	sid := "sid-lead"
	seedTeam(t, f.m.store, uid(9), sid, f.clock.Load())
	f.compact.err = errors.New("row corrupt")
	got, err := modReader{m: f.m}.ModTeamRead(sid)
	if err != nil || got.Role != team.SeatLead || got.Compaction != nil {
		t.Fatalf("got %+v err %v", got, err)
	}
	if code, v, raw := f.compactionGet(sid); code != 200 || v.Effective.Threshold != hostconfig.DefaultCompaction.Team.Threshold {
		t.Fatalf("App GET: %d %s", code, raw)
	}
}

func TestModReader_MemberWithUnreadableSwitchesStillGetsCompaction(t *testing.T) {
	f := newFixture(t)
	sid := "sid-member"
	f.makeMember(sid)
	f.switches.mu.Lock()
	f.switches.err = errors.New("config down")
	f.switches.mu.Unlock()
	got, err := modReader{m: f.m}.ModTeamRead(sid)
	if err != nil || got.Role != team.SeatMember || got.Compaction == nil {
		t.Fatalf("got %+v err %v", got, err)
	}
}

// Both readers of a member's effective settings get "managed":true (the mod drops the whole answer without the key) and no reason.
func TestModReader_MemberCompactionIsManagedOnTheWire(t *testing.T) {
	f := newFixture(t)
	sid := "sid-member"
	f.makeMember(sid) // fakeAllOn: member_auto is on
	check := func(who string, raw []byte) {
		t.Helper()
		var e map[string]any
		if err := json.Unmarshal(raw, &e); err != nil {
			t.Fatalf("%s: decode %s: %v", who, raw, err)
		}
		if _, reason := e["reason"]; e["managed"] != true || reason {
			t.Errorf("%s: %s, want managed true and no reason", who, raw)
		}
	}

	code, _, body := f.compactionGet(sid)
	var view struct{ Effective json.RawMessage }
	if err := json.Unmarshal(body, &view); code != http.StatusOK || err != nil {
		t.Fatalf("App GET: %d %s (%v)", code, body, err)
	}
	check("App GET", view.Effective)

	got, err := modReader{m: f.m}.ModTeamRead(sid)
	if err != nil || got.Compaction == nil {
		t.Fatalf("mod read: %+v err %v", got, err)
	}
	raw, err := json.Marshal(got.Compaction)
	if err != nil {
		t.Fatal(err)
	}
	check("mod read", raw)
}

func TestModReader_RoleChangedBetweenTheTwoReadsMeansNoCompaction(t *testing.T) {
	f := newFixture(t)
	sid := "sid-lead"
	seedTeam(t, f.m.store, uid(9), sid, f.clock.Load())
	racing := func(string) (team.CompactionView, error) { return team.CompactionView{Role: roleNone}, nil }
	got, err := modReader{m: f.m, view: racing}.ModTeamRead(sid)
	if err != nil || got.Role != team.SeatLead || got.Compaction != nil {
		t.Fatalf("got %+v err %v", got, err)
	}
}
