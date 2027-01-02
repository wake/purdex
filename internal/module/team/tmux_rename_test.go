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

// What cannot be told is no verdict (a failed op cannot be undone): the op waits, and the name it had before is not asked about,
// it may be another session's by now. At RelayBusyCapS the rule for no status stands, so a failure that lasts cannot hold the op.
func TestSweep_AStatusThatCannotBeToldIsNoVerdictUntilTheCap(t *testing.T) {
	boom := errors.New("tmux: server busy")
	for name, c := range map[string]struct{ breakIt, mend func(f *fixture) }{
		"the listing fails": {func(f *fixture) { f.tmux.SetListPanePlacementsError(boom) },
			func(f *fixture) { f.tmux.SetListPanePlacementsError(nil) }},
		"the generation cannot be read": {func(f *fixture) { f.tmux.SetPaneIdentityErr(boom) },
			func(f *fixture) { f.tmux.SetPaneIdentityErr(nil) }},
		"linked into several sessions": {func(f *fixture) { f.tmux.SetPaneAmbiguous("%0", true) },
			func(f *fixture) { f.tmux.SetPaneAmbiguous("%0", false) }},
		"the registry cannot be read": {func(f *fixture) { f.origins.setReadErr(true) },
			func(f *fixture) { f.origins.setReadErr(false) }},
		"renamed in tmux, no event since": {func(f *fixture) { f.rename("%0", "new-name", "newer-name") },
			func(f *fixture) { f.usage.setStatus("newer-name", "running") }},
	} {
		for _, mended := range []bool{true, false} {
			t.Run(name, func(t *testing.T) {
				f := newFixture(t)
				op := f.requestedMemberOp()
				f.renamedMember("running")
				f.usage.setStatus(memberTmux, "idle") // another session has the member's first name
				if code, _, ae := f.seen(op.ID, "sid-m1"); code != 200 {
					t.Fatalf("seen: %d %+v", code, ae)
				}
				c.breakIt(f)
				for range 4 {
					f.clock.Add(14 * minute)
					f.sweepTimeouts()
					if got := f.op(op.ID); got.State != team.RelayRequested {
						t.Fatalf("before the cap: %s %s, want still requested", got.State, got.Reason)
					}
				}
				want := team.RelayReasonMemberUnresponsive
				if mended {
					c.mend(f)
					want = team.RelayReasonMemberBusyTimeout // its status is read again: a turn that ran to the cap
				}
				f.clock.Add(4 * minute)
				f.sweepTimeouts()
				if got := f.op(op.ID); got.State != team.RelayFailed || got.Reason != want {
					t.Fatalf("at the cap: %s %s, want failed %s", got.State, got.Reason, want)
				}
			})
		}
	}
}

// A rename through the App moves the status to the new name; one that lands between the listing and the lookup is no "no status".
func TestSweep_ARenameBetweenTheListingAndTheLookupIsNoVerdict(t *testing.T) {
	f := newFixture(t)
	op := f.requestedMemberOp()
	f.renamedMember("waiting")
	f.showIn("sid-m1", "_mem001", "new-name:@1.%0") // the registry has the current name: nothing else hints at a rename
	f.clock.Add(minute)
	f.usage.mu.Lock()
	f.usage.onStatus = func() {
		f.rename("%0", "new-name", "newest-name")
		f.usage.mu.Lock()
		delete(f.usage.status, "new-name")
		f.usage.mu.Unlock()
		f.usage.setStatus("newest-name", "waiting")
	}
	f.usage.mu.Unlock()
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayRequested {
		t.Fatalf("renamed during the sweep: %s %s, want still requested", got.State, got.Reason)
	}
	f.sweepTimeouts()
	if got := f.op(op.ID); got.Reason != team.RelayReasonMemberBlocked {
		t.Fatalf("the next sweep: %s %s, want %s", got.State, got.Reason, team.RelayReasonMemberBlocked)
	}
}

// stoppingTmux is a tmux whose pane listing is cut short by the daemon's Stop.
type stoppingTmux struct {
	tmuxOps
	stop context.CancelFunc
}

func (s *stoppingTmux) ListPanePlacements(ctx context.Context) (map[string]tmux.PanePlacement, error) {
	s.stop()
	<-ctx.Done()
	return nil, ctx.Err()
}

// A look cut short by Stop is no verdict either, also at the cap: the next daemon judges the op.
func TestSweep_ALookCutShortByStopIsNoVerdict(t *testing.T) {
	f := newFixture(t)
	op := f.requestedMemberOp()
	f.renamedMember("running")
	f.clock.Add(61 * minute)
	f.m.tmux = &stoppingTmux{tmuxOps: f.m.tmux, stop: f.m.stopCancel}
	f.sweepTimeouts()
	if got := f.op(op.ID); got.State != team.RelayRequested {
		t.Fatalf("stopped during the look: %s %s, want still requested", got.State, got.Reason)
	}
}

// A sweep reads the registry once for all its members, and not at all when no member op is in requested.
func TestSweep_ReadsTheRegistryOnceForItsMembers(t *testing.T) {
	f := newFixture(t)
	counts := func() (single, batch int) {
		f.origins.mu.Lock()
		defer f.origins.mu.Unlock()
		return f.origins.singleCalls, f.origins.batchCalls
	}
	f.sweepTimeouts()
	if s, b := counts(); s != 0 || b != 0 {
		t.Fatalf("no op: %d single %d batch reads, want none", s, b)
	}
	f.requestedMemberOp()
	s0, b0 := counts()
	f.sweepTimeouts()
	if s, b := counts(); s != s0 || b != b0+1 {
		t.Fatalf("one sweep: %d single %d batch reads, want 0 and 1", s-s0, b-b0)
	}
}

// busyAt15 is a renamed member 15 minutes into its turn, and its row.
func (f *fixture) busyAt15() (team.RelayOp, memberRow) {
	f.t.Helper()
	op := f.requestedMemberOp()
	f.renamedMember("running")
	if code, _, ae := f.seen(op.ID, "sid-m1"); code != 200 {
		f.t.Fatalf("seen: %d %+v", code, ae)
	}
	mr, _, _, _ := f.m.store.ActiveMemberInLiveTeam("sid-m1")
	return f.op(op.ID), mr
}

func (f *fixture) noticeMarked(opID string) bool {
	f.m.busyMu.Lock()
	defer f.m.busyMu.Unlock()
	_, ok := f.m.busyNoticed[opID]
	return ok
}

func TestBusy_ATmuxThatCannotAnswerLeavesTheNoticeOwed(t *testing.T) {
	f := newFixture(t)
	op, mr := f.busyAt15()
	f.tmux.SetListPanePlacementsError(errors.New("tmux: server busy"))
	f.m.busyNoticeOnce(op, mr)
	waitFor(t, func() bool { return !f.noticeMarked(op.ID) })
	if n := len(f.busyNotices()); n != 0 {
		t.Fatalf("%d notices while tmux did not answer", n)
	}
	f.tmux.SetListPanePlacementsError(nil)
	f.m.busyNoticeOnce(op, mr)
	waitFor(t, func() bool { return len(f.busyNotices()) == 1 })
}

// The op is read after the slow look at the status: a claim during that look drops the notice.
func TestBusy_AClaimDuringTheStatusLookDropsTheNotice(t *testing.T) {
	f := newFixture(t)
	op, mr := f.busyAt15()
	claimed := make(chan int, 1)
	f.usage.mu.Lock()
	f.usage.onStatus = func() {
		code, _, _ := f.claim(op.ID, "sid-m1")
		claimed <- code
	}
	f.usage.mu.Unlock()
	f.m.busyNoticeOnce(op, mr)
	if code := <-claimed; code != 200 {
		t.Fatalf("claim: %d", code)
	}
	f.m.sweepWG.Wait()
	if n := len(f.busyNotices()); n != 0 {
		t.Fatalf("%d notices for an op claimed meanwhile", n)
	}
}

// slowListing is a tmux whose pane listing never comes back; its other reads do.
type slowListing struct {
	tmuxOps
}

func (s *slowListing) ListPanePlacements(ctx context.Context) (map[string]tmux.PanePlacement, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

func (s *slowListing) PaneIdentity(ctx context.Context, target, option string) (tmux.PaneIdentity, error) {
	if err := ctx.Err(); err != nil {
		return tmux.PaneIdentity{}, err
	}
	return s.tmuxOps.PaneIdentity(ctx, target, option)
}

// A listing that hangs leaves time to read the generation: the seat keeps both the registry's name and its tmux_instance.
func TestRoster_AHangingListingDoesNotCostTheGeneration(t *testing.T) {
	f := renamedSeats(t)
	f.m.tmux = &slowListing{tmuxOps: f.m.tmux}
	if got := f.getRoster().Teams[0].Lead; got.TmuxSession != "old-lead" || got.TmuxInstance == "" {
		t.Fatalf("lead = %q instance %q, want old-lead with its generation", got.TmuxSession, got.TmuxInstance)
	}
}
