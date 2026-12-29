package teammod

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/modevents"
	"github.com/wake/purdex/internal/module/hostconfig"
	modeventsmod "github.com/wake/purdex/internal/module/modevents"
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

	// The mod's answer goes through the modevents module, which copies it into its own struct: read it off the real socket.
	dir, err := os.MkdirTemp("/tmp", "pdxt-") // t.TempDir is too long for a unix socket path
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: dir}})
	svc, _ := f.core.Registry.Get(team.ModReadKey)
	c.Registry.Register(team.ModReadKey, svc)
	me := modeventsmod.New()
	if err := me.Init(c); err != nil {
		t.Fatal(err)
	}
	if err := me.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = me.Stop(context.Background()) })
	path, _ := modevents.ResolveSocketPath(dir)
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, "unix", path)
	}}
	defer tr.CloseIdleConnections()
	res, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("http://pdx" + modevents.TeamPath + "?session_id=" + sid)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var got struct {
		Role       string
		Compaction json.RawMessage
	}
	if err := json.NewDecoder(res.Body).Decode(&got); res.StatusCode != http.StatusOK || err != nil || got.Role != team.SeatMember {
		t.Fatalf("mod socket: %d %+v (%v)", res.StatusCode, got, err)
	}
	check("mod socket", got.Compaction)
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
