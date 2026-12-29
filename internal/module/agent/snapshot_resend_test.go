package agent

import (
	"testing"
	"time"

	"github.com/wake/purdex/internal/modevents"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/tmux"
)

// staleSnapshotRig: the first subscriber was told running (A); the turn then
// ended (B, idle) and, before the worker ran, a second subscriber connected
// and was told idle by its snapshot.
func staleSnapshotRig(t *testing.T) (first, second *workerRig) {
	t.Helper()
	first = newWorkerRig(t)
	seedIdentityFrame(t, first.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	first.modRunning()
	first.round()
	wantOneEmit(t, "baseline", first.drain(t), "code-work", "running", "mod")

	first.modSeq(3, modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer"}`)
	second = first.subscribe(t)
	wantOneEmit(t, "snapshot", second.drain(t), "code-work", "idle", "mod")
	return first, second
}

// subscribe connects one more subscriber to r's module and sends it the snapshot.
func (r *workerRig) subscribe(t *testing.T) *workerRig {
	t.Helper()
	sub := r.m.core.Events.AddTestSubscriber()
	t.Cleanup(func() { r.m.core.Events.RemoveTestSubscriber(sub) })
	r.m.sendSnapshot(sub)
	return &workerRig{m: r.m, clock: r.clock, sub: sub}
}

// #4369: the light returned to what the worker last sent, but the second
// subscriber never saw that one. It is sent once more, and only once.
func TestSnapshotResend_LightThatWentBackIsSentOnce(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	first.round()
	wantOneEmit(t, "after the light went back", second.drain(t), "code-work", "running", "mod")

	first.m.modMu.Lock()
	first.m.markDirtyLocked(modSID1, modevents.TypeHeartbeat)
	first.m.modMu.Unlock()
	first.round()
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent again: %+v", got)
	}
}

// The mod went quiet (the light falls back to the hook's), a subscriber
// connected, and a heartbeat brought the mod back, all between two rounds: the
// heartbeat changes nothing, so only the snapshot can ask for the round.
func TestSnapshotResend_ModThatCameBackBetweenRounds(t *testing.T) {
	r := newWorkerRig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	r.modRunning()
	r.round()
	r.drain(t)

	r.advance(time.Hour)
	second := r.subscribe(t)
	wantOneEmit(t, "snapshot", second.drain(t), "code-work", "idle", "hook")
	r.modSeq(3, modevents.TypeHeartbeat, `{"turn_id":"t1"}`)
	r.round()
	wantOneEmit(t, "after the mod came back", second.drain(t), "code-work", "running", "mod")
	r.round()
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent again: %+v", got)
	}
}

// A snapshot that says what is already on the wire asks for nothing.
func TestSnapshotResend_SameLightAsksForNothing(t *testing.T) {
	r := newWorkerRig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	r.modRunning()
	r.round()
	r.drain(t)
	second := r.subscribe(t)
	wantOneEmit(t, "snapshot", second.drain(t), "code-work", "running", "mod")
	if d := modDirtySIDs(r.m); len(d) != 0 {
		t.Fatalf("dirty = %v, want none", d)
	}
	r.m.emitSessionState("work", "mod", nil)
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent again: %+v", got)
	}
}

// A renamed session still owes the resend.
func TestSnapshotResend_SurvivesARename(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	first.m.mu.Lock()
	first.m.renameSessionLocked("work", "renamed")
	first.m.mu.Unlock()
	fake := first.m.tmux.(*tmux.FakeExecutor)
	fake.SetPaneSessionName("%5", "renamed")
	first.m.paneSnapTTL = 0
	first.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{{Code: "code-work", Name: "renamed"}}}
	first.round()
	wantOneEmit(t, "after the rename", second.drain(t), "code-work", "running", "mod")
}
