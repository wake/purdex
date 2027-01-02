package teammod

import (
	"context"
	"errors"
	"testing"

	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// ---- a seat whose tmux session was renamed after its agent started (#4704): the registry keeps the old name for good ----

// renamedSeats is a team of a lead, a spawned and an adopted member, each in a tmux session the registry names old-*.
func renamedSeats(t *testing.T) *fixture {
	t.Helper()
	f := newFixture(t)
	f.memberTeam("")
	adopted := newMember("op-m2", uid(1), "sid-m2", "_mem002", f.clock.Load())
	adopted.Origin, adopted.TmuxSession = team.MemberOriginAdopted, "old-adopted"
	if err := f.m.store.InsertMember(adopted); err != nil {
		t.Fatal(err)
	}
	for i, s := range [][2]string{{"sid-1", "lead"}, {"sid-m1", "spawned"}, {"sid-m2", "adopted"}} {
		f.tmux.AddSession("old-"+s[1], "/") // $i, pane %i
		pane := "%" + string(rune('0'+i))
		f.tmux.SetPaneSessionName(pane, "old-"+s[1])
		f.showIn(s[0], map[string]string{"sid-1": "_abc123", "sid-m1": "_mem001", "sid-m2": "_mem002"}[s[0]], "old-"+s[1]+":@1."+pane)
	}
	return f
}

// rename renames the tmux session of pane; the registry does not hear of it.
func (f *fixture) rename(pane, from, to string) {
	f.t.Helper()
	if err := f.tmux.RenameSession(from, to); err != nil {
		f.t.Fatal(err)
	}
	f.tmux.SetPaneSessionName(pane, to)
}

func (f *fixture) wantSeatNames(what, lead, spawned, adopted string) {
	f.t.Helper()
	tr := f.getRoster().Teams[0]
	if len(tr.Members) != 2 {
		f.t.Fatalf("%s: %d members", what, len(tr.Members))
	}
	if a, b, c := tr.Lead.TmuxSession, tr.Members[0].TmuxSession, tr.Members[1].TmuxSession; a != lead || b != spawned || c != adopted {
		f.t.Fatalf("%s: lead %q spawned %q adopted %q, want %q %q %q", what, a, b, c, lead, spawned, adopted)
	}
}

func TestRoster_ALiveSeatCarriesTheNameTmuxGivesNow(t *testing.T) {
	f := renamedSeats(t)
	f.wantSeatNames("before", "old-lead", "old-spawned", "old-adopted")
	w := f.watchRoster()
	w.drain()
	f.m.rosterSync(true)
	if evs := w.drain(); len(evs) > 1 {
		t.Fatalf("%d events", len(evs))
	}
	f.rename("%0", "old-lead", "new lead")
	f.rename("%1", "old-spawned", "new-spawned")
	f.rename("%2", "old-adopted", "new-adopted")
	f.wantSeatNames("after", "new lead", "new-spawned", "new-adopted")

	f.m.rosterSync(true) // the sweeper's liveness tick; no team write happened
	evs := w.drain()
	if len(evs) != 1 || evs[0].Op != "changed" || evs[0].Teams[0].Lead.TmuxSession != "new lead" {
		t.Fatalf("events after the rename = %+v, want one changed with the new name", evs)
	}
	f.m.rosterSync(true)
	if evs := w.drain(); len(evs) != 0 {
		t.Fatalf("%d events for an unchanged roster", len(evs))
	}
}

// Without an answer about the pane the registry's name stands.
func TestRoster_TheRegistryNameStandsWhenTmuxCannotName(t *testing.T) {
	for name, breakIt := range map[string]func(f *fixture){
		"the listing fails":                func(f *fixture) { f.tmux.SetListPanePlacementsError(errors.New("tmux: server busy")) },
		"the generation cannot be read":    func(f *fixture) { f.tmux.SetPaneIdentityErr(errors.New("tmux: server busy")) },
		"linked into several sessions":     func(f *fixture) { f.tmux.SetPaneAmbiguous("%0", true) },
		"tmux restarted since (reused %0)": func(f *fixture) { f.tmux.SetInstance("200:1700000999") },
		"no tmux":                          func(f *fixture) { f.m.tmux = nil },
	} {
		t.Run(name, func(t *testing.T) {
			f := renamedSeats(t)
			f.rename("%0", "old-lead", "new-lead")
			breakIt(f)
			if got := f.getRoster().Teams[0].Lead.TmuxSession; got != "old-lead" {
				t.Fatalf("lead = %q, want the registry's old-lead", got)
			}
		})
	}
}

// One listing names every seat of a build, and it is read before the generation the entries are checked against.
func TestRoster_OneListingNamesEverySeat(t *testing.T) {
	f := renamedSeats(t)
	c := &countingTmux{tmuxOps: f.m.tmux}
	f.m.tmux = c
	f.getRoster()
	if len(c.calls) != 2 || c.calls[0] != "list" || c.calls[1] != "identity" {
		t.Fatalf("tmux calls = %v, want one list, then one identity", c.calls)
	}
}

type countingTmux struct {
	tmuxOps
	calls []string
}

func (c *countingTmux) ListPanePlacements(ctx context.Context) (map[string]tmux.PanePlacement, error) {
	c.calls = append(c.calls, "list")
	return c.tmuxOps.ListPanePlacements(ctx)
}

func (c *countingTmux) PaneIdentity(ctx context.Context, target, option string) (tmux.PaneIdentity, error) {
	c.calls = append(c.calls, "identity")
	return c.tmuxOps.PaneIdentity(ctx, target, option)
}

// renamedMember puts the member's agent in a tmux session renamed to new-name; the agent module holds its status there only.
func (f *fixture) renamedMember(status string) {
	f.tmux.AddSession("tm-1", "/") // $0, pane %0
	f.tmux.SetPaneSessionName("%0", "tm-1")
	f.showIn("sid-m1", "_mem001", "tm-1:@1.%0")
	f.rename("%0", "tm-1", "new-name")
	f.usage.setStatus("new-name", status)
}

func TestSweep_TheStatusOfARenamedMemberIsStillRead(t *testing.T) {
	f := newFixture(t)
	op := f.requestedMemberOp()
	f.renamedMember("waiting")
	f.clock.Add(minute)
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayFailed || got.Reason != team.RelayReasonMemberBlocked {
		t.Fatalf("after 60 s: %s %s, want failed %s", got.State, got.Reason, team.RelayReasonMemberBlocked)
	}
}

func TestBusy_TheNoticeGoesForARenamedMember(t *testing.T) {
	f := newFixture(t)
	op := f.requestedMemberOp()
	f.renamedMember("running")
	if code, _, ae := f.seen(op.ID, "sid-m1"); code != 200 {
		t.Fatalf("seen: %d %+v", code, ae)
	}
	f.clock.Add(15 * minute)
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayRequested {
		t.Fatalf("at 15 min: %s %s, want still requested", got.State, got.Reason)
	}
	waitFor(t, func() bool { return len(f.busyNotices()) == 1 })
}

// A registry that cannot be read names no session: no verdict that cannot be undone is made on it.
func TestSweep_AnUnreadableRegistryIsNoVerdictOnAMember(t *testing.T) {
	f := newFixture(t)
	op := f.requestedMemberOp()
	f.renamedMember("waiting")
	f.clock.Add(minute)
	f.origins.setReadErr(true)
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayRequested {
		t.Fatalf("unreadable registry: %s %s, want still requested", got.State, got.Reason)
	}
	f.origins.setReadErr(false)
	f.sweepTimeouts()
	if got := f.op(op.ID); got.Reason != team.RelayReasonMemberBlocked {
		t.Fatalf("readable again: %s %s", got.State, got.Reason)
	}
}
