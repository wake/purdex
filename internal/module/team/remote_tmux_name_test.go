package teammod

import (
	"context"
	"errors"
	"strings"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

// ---- a member whose tmux session was renamed (#4708): on another host its name is the one that host's GET /api/peers gives ----

// namedRemote is a team with one member on hostM stored as stored-name; *answer and *failure are what the host says next.
func namedRemote(t *testing.T) (f *fixture, answer *[]ipeers.PeerRecord, failure *error) {
	t.Helper()
	f, _ = remoteFixture(t)
	f.remoteRow("abc12", "hostM", "mk1", rowActive)
	f.setRowText("abc12", "tmux_session", "stored-name")
	answer, failure = new([]ipeers.PeerRecord), new(error)
	f.m.peerRecords = func(context.Context, string) ([]ipeers.PeerRecord, error) { return *answer, *failure }
	return f, answer, failure
}

func tmuxRecord(sessionID, kind, name string) ipeers.PeerRecord {
	r := remoteRecord(sessionID, 10, "m", "")
	r.RowKind, r.TmuxName = kind, name
	return r
}

// wantRemoteName reads the host (GET /api/team waits for it) and checks the name in that answer and in the roster.
func (f *fixture) wantRemoteName(what, want string) {
	f.t.Helper()
	f.clock.Add(remoteReadingFreshMs)
	if got := memberOf(f.t, f.leadTeamView(), "sid-abc12").TmuxSession; got != want {
		f.t.Fatalf("%s: GET /api/team = %q, want %q", what, got, want)
	}
	r, err := f.m.buildRoster()
	if err != nil {
		f.t.Fatal(err)
	}
	if m, ok := rosterMemberOf(f.t, r, "sid-abc12"); !ok || m.TmuxSession != want {
		f.t.Fatalf("%s: roster = %q (seat %v), want %q", what, m.TmuxSession, ok, want)
	}
}

func TestRemoteMember_CarriesTheNameItsHostGivesNow(t *testing.T) {
	f, answer, failure := namedRemote(t)
	other := tmuxRecord("sid-other", "session", "another-session")
	*answer = []ipeers.PeerRecord{other, tmuxRecord("sid-abc12", "session", "renamed")}
	f.wantRemoteName("renamed on its host", "renamed")
	*answer = []ipeers.PeerRecord{other, tmuxRecord("sid-abc12", "session", "renamed again")}
	f.wantRemoteName("renamed once more", "renamed again")
	*failure = errors.New("timeout")
	f.wantRemoteName("the host does not answer: its last word stands", "renamed again")

	// Showing only: what acts on the member reads the row, and the row keeps its name.
	var stored string
	if err := f.m.store.db.QueryRow(`SELECT tmux_session FROM team_members WHERE spawn_op = 'abc12'`).Scan(&stored); err != nil || stored != "stored-name" {
		t.Fatalf("stored = %q, %v", stored, err)
	}
}

// What the host does not say leaves the stored name: never a blank, never a lost seat, never the name before.
func TestRemoteMember_TheStoredNameStandsWhenItsHostGivesNone(t *testing.T) {
	for name, rows := range map[string][]ipeers.PeerRecord{
		"an empty name":               {tmuxRecord("sid-abc12", "session", "")},
		"a control character":         {tmuxRecord("sid-abc12", "session", "cut\x1b")},
		"longer than we take":         {tmuxRecord("sid-abc12", "session", strings.Repeat("x", 300))},
		"two sessions claim it":       {tmuxRecord("sid-abc12", "session", "one"), tmuxRecord("sid-abc12", "session", "two"), tmuxRecord("sid-abc12", "session", "one")},
		"an entry row (frozen name)":  {tmuxRecord("sid-abc12", "entry", "frozen-name")},
		"another session is listed":   {tmuxRecord("sid-other", "session", "another-session")},
		"no session is listed at all": {},
	} {
		t.Run(name, func(t *testing.T) {
			f, answer, _ := namedRemote(t)
			*answer = []ipeers.PeerRecord{tmuxRecord("sid-abc12", "session", "renamed")}
			f.wantRemoteName("before", "renamed")
			*answer = rows
			f.wantRemoteName("after", "stored-name")
		})
	}
}

// A host can list a second tmux session for the conversation and say itself that it is ambiguous (internal/peers
// TestBuild_TwoSessionsSameOwnerSessionID_EntryConsumedOnce): that row names nothing, wherever it stands.
func TestRemoteMember_AnAmbiguousRowDoesNotNameIt(t *testing.T) {
	f, answer, _ := namedRemote(t)
	sure, unsure := tmuxRecord("sid-abc12", "session", "renamed"), tmuxRecord("sid-abc12", "session", "other")
	unsure.Reason = "ambiguous"
	*answer = []ipeers.PeerRecord{sure, unsure}
	f.wantRemoteName("ambiguous row last", "renamed")
	*answer = []ipeers.PeerRecord{unsure, sure}
	f.wantRemoteName("ambiguous row first", "renamed")
	*answer = []ipeers.PeerRecord{unsure}
	f.wantRemoteName("ambiguous row alone", "stored-name")
}

// A seat given back shows the stored name, also while its session lives on and its host lists it.
func TestRemoteMember_AReleasedSeatShowsTheStoredName(t *testing.T) {
	f, answer, _ := namedRemote(t)
	f.remoteRow("def34", "hostM", "mk2", rowActive) // keeps the host asked
	f.setRowText("abc12", "state", string(team.MemberReleased))
	*answer = []ipeers.PeerRecord{tmuxRecord("sid-abc12", "session", "renamed"), tmuxRecord("sid-def34", "session", "live")}
	v := f.leadTeamView()
	if a, b := memberOf(t, v, "sid-abc12").TmuxSession, memberOf(t, v, "sid-def34").TmuxSession; a != "stored-name" || b != "live" {
		t.Fatalf("released = %q live = %q, want stored-name and live", a, b)
	}
}

// ---- GET /api/team: a live member of this host carries the name tmux gives now, as in the roster (#4704) ----

func TestTeamView_ALiveMemberCarriesTheNameTmuxGivesNow(t *testing.T) {
	f := renamedSeats(t)
	f.rename("%1", "old-spawned", "new-spawned")
	f.rename("%2", "old-adopted", "new-adopted")
	c := &countingTmux{tmuxOps: f.m.tmux}
	f.m.tmux = c
	v := f.leadTeamView()
	if a, b := memberOf(t, v, "sid-m1").TmuxSession, memberOf(t, v, "sid-m2").TmuxSession; a != "new-spawned" || b != "new-adopted" {
		t.Fatalf("names = %q %q, want new-spawned and new-adopted", a, b)
	}
	if len(c.calls) != 2 || c.calls[0] != "list" || c.calls[1] != "identity" {
		t.Fatalf("tmux calls = %v, want one list, then one identity", c.calls)
	}
}

func TestTeamView_TheStoredNameStandsWhenTmuxCannotName(t *testing.T) {
	for name, breakIt := range map[string]func(f *fixture){
		"the listing fails": func(f *fixture) { f.tmux.SetListPanePlacementsError(errors.New("tmux: server busy")) },
		"the registry fails after the caller is known": func(f *fixture) {
			f.origins.batchHook = func() { f.origins.setReadErr(true) }
		},
		"the registry does not list it": func(f *fixture) { f.origins.hide("sid-m2") },
		"the pane is in no session":     func(f *fixture) { f.tmux.SetPaneSessionName("%2", "") },
		"no tmux":                       func(f *fixture) { f.m.tmux = nil },
		"its seat was given back":       func(f *fixture) { f.setRowText("op-m2", "state", string(team.MemberReleased)) },
	} {
		t.Run(name, func(t *testing.T) {
			f := renamedSeats(t)
			f.rename("%2", "old-adopted", "new-adopted")
			breakIt(f)
			if got := memberOf(t, f.leadTeamView(), "sid-m2").TmuxSession; got != "old-adopted" {
				t.Fatalf("adopted = %q, want the stored old-adopted", got)
			}
		})
	}
}
