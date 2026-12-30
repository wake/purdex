package agent

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"strings"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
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
// heartbeat marks no sid dirty, so only the snapshot can ask for the resend.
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
	r.round()
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent again: %+v", got)
	}
}

// A snapshot that did not reach its subscriber asks for nothing.
func TestSnapshotResend_UnsentSnapshotAsksForNothing(t *testing.T) {
	r := newWorkerRig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	r.modRunning()
	r.round()
	r.modSeq(3, modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer"}`)
	gone := r.m.core.Events.AddTestSubscriber()
	r.m.core.Events.RemoveTestSubscriber(gone)
	r.m.sendSnapshot(gone)
	if d, ok := lastEmittedDigest(r.m, "work"); !ok || d.resendBy != 0 {
		t.Fatalf("baseline = %+v (%v), want it unmarked", d, ok)
	}
}

// An agent.v2 subscriber is caught up the same way.
func TestSnapshotResend_V2Subscriber(t *testing.T) {
	r, sub := v2Rig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	r.modRunning()
	r.round()
	rawFrames(t, sub)
	r.modSeq(3, modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer"}`)
	r.m.sendSnapshot(sub)
	snap, _ := oneSnapshot(t, sub)
	if e, ok := entryFor(snap, "code-work"); !ok || e.Event.Status != "idle" {
		t.Fatalf("snapshot entry = %+v (%v), want idle", e, ok)
	}
	r.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	r.round()
	r.round()
	got := (&workerRig{m: r.m, clock: r.clock, sub: sub}).drain(t)
	wantOneEmit(t, "after the light went back", got, "code-work", "running", "mod")
}

// A light that could not be sent stays owed, with no other event to ask again.
func TestSnapshotResend_StaysOwedUntilSent(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	known := first.m.sessions
	first.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{}} // "work" has no code
	first.round()
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent without a code: %+v", got)
	}
	first.m.sessions = known
	first.round()
	wantOneEmit(t, "once the code is back", second.drain(t), "code-work", "running", "mod")
}

// A frame with no session id is owed its light too: here the snapshot said
// idle, and the status went back with nothing broadcast.
func TestSnapshotResend_FrameWithoutASessionID(t *testing.T) {
	r := newWorkerRig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, "", "/w")
	set := func(status agentpkg.Status) {
		t.Helper()
		f := loadFrame(t, r.m, "%5", 501, "s501")
		f.Status = status
		if _, err := r.m.frames.Upsert(f); err != nil {
			t.Fatal(err)
		}
	}
	set(agentpkg.StatusRunning)
	r.m.emitSessionState("work", "mod", nil)
	wantOneEmit(t, "baseline", r.drain(t), "code-work", "running", "hook")
	set(agentpkg.StatusIdle)
	second := r.subscribe(t)
	wantOneEmit(t, "snapshot", second.drain(t), "code-work", "idle", "hook")
	set(agentpkg.StatusRunning)
	r.round()
	wantOneEmit(t, "after the light went back", second.drain(t), "code-work", "running", "hook")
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
	first.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{{Code: "code-work", Name: "renamed"}}}
	first.round()
	wantOneEmit(t, "after the rename", second.drain(t), "code-work", "running", "mod")
}

// One session whose projection cannot be read does not hold up the others.
func TestSnapshotResend_UnreadableSessionDoesNotStopTheOthers(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	first.m.takeModDirty(first.clock.Now()) // only the mark asks for "work"
	first.m.mu.Lock()
	first.m.lastEmittedLights["other"] = lightsDigest{resendBy: first.clock.Now().Add(resendFor).UnixNano()} // sorts before "work"
	first.m.mu.Unlock()
	orig := projectionForSessionFn
	t.Cleanup(func() { projectionForSessionFn = orig })
	projectionForSessionFn = func(m *Module, code, name string) (*SessionProjection, error) {
		if name == "other" {
			return nil, errors.New("boom")
		}
		return orig(m, code, name)
	}
	first.round()
	wantOneEmit(t, "the readable session", second.drain(t), "code-work", "running", "mod")
	first.advance(resendFor + time.Second) // past the limit, but an unreadable session is not judged
	first.round()
	if _, ok := lastEmittedDigest(first.m, "other"); !ok {
		t.Fatal("the unreadable session is no longer owed its light")
	}
}

// What cannot be sent (here a session with no code, as one that is gone) is
// given up after resendFor, with one log line that names nothing. Later
// snapshots do not move the limit.
func TestSnapshotResend_GivesUpAfterALimit(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.advance(time.Minute)
	first.subscribe(t)
	first.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{}}
	v2 := first.m.core.Events.AddTestSubscriberWith(core.FeatureAgentV2)
	t.Cleanup(func() { first.m.core.Events.RemoveTestSubscriber(v2) })
	first.m.sendSnapshot(v2)
	second.drain(t)
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	first.advance(resendFor - time.Minute)
	first.round()
	if d, ok := lastEmittedDigest(first.m, "work"); !ok || d.resendBy == 0 {
		t.Fatalf("baseline = %+v (%v), want it still owed at the limit", d, ok)
	}
	first.advance(time.Second)
	first.round()
	first.round()
	if d, ok := lastEmittedDigest(first.m, "work"); ok {
		t.Fatalf("baseline = %+v, want none", d)
	}
	if n := strings.Count(logged.String(), "gave up"); n != 1 || strings.Contains(logged.String(), "work") {
		t.Fatalf("log = %q, want one line without the session", logged.String())
	}
	if got := second.drain(t); len(got) != 0 {
		t.Fatalf("sent for a session that is gone: %+v", got)
	}
}

// A stuck tmux is met outside the emit slot, and the slot is then not entered.
func TestSnapshotResend_StuckTmuxDoesNotHoldTheSlot(t *testing.T) {
	first, second := staleSnapshotRig(t)
	first.round() // consume the dirty sid
	second.drain(t)
	first.m.mu.Lock()
	d := first.m.lastEmittedLights["work"]
	d.resendBy = first.clock.Now().Add(resendFor).UnixNano()
	first.m.lastEmittedLights["work"] = d
	first.m.mu.Unlock()

	origTimeout := paneSnapshotTimeout
	paneSnapshotTimeout = time.Millisecond
	t.Cleanup(func() { paneSnapshotTimeout = origTimeout })
	reads := 0
	fake := first.m.tmux.(*tmux.FakeExecutor)
	fake.SetReadHook(func(ctx context.Context, op tmux.ReadOp, _ string) error {
		if op != tmux.ReadListPanePlacements {
			return nil
		}
		reads++
		if !first.m.emit.mu.TryLock() {
			t.Error("panes listed while the emit slot is held")
		} else {
			first.m.emit.mu.Unlock()
		}
		<-ctx.Done()
		return ctx.Err()
	})
	first.round()
	if reads != 1 {
		t.Fatalf("pane listings = %d, want 1", reads)
	}
	fake.SetReadHook(nil)
	paneSnapshotTimeout = origTimeout
	first.round()
	wantOneEmit(t, "once tmux answers", second.drain(t), "code-work", "idle", "mod")
}

// An agent.snapshot that missed a session leaves its subscriber without the
// light, though the light never changed.
func TestSnapshotResend_V2SnapshotThatMissedASession(t *testing.T) {
	r, sub := v2Rig(t)
	seedIdentityFrame(t, r.m, "%5", "cc", 501, "s501", 10, modSID1, "/w")
	r.m.tmux.(*tmux.FakeExecutor).SetPanePID("%5", "100")
	origAlive, origStart, origAncestor := isPidAliveFn, processStartTimeFn, pidAncestorIncludesFn
	t.Cleanup(func() { isPidAliveFn, processStartTimeFn, pidAncestorIncludesFn = origAlive, origStart, origAncestor })
	isPidAliveFn = func(int) bool { return true }
	processStartTimeFn = func(int) (string, error) { return "s501", nil }
	pidAncestorIncludesFn = func(int, int) bool { return true }
	r.modRunning()
	r.round()
	wantOneEmit(t, "baseline", (&workerRig{m: r.m, clock: r.clock, sub: sub}).drain(t), "code-work", "running", "mod")

	pidAncestorIncludesFn = func(int, int) bool { return false } // the parent pid could not be read
	r.m.sendSnapshot(sub)
	if snap, _ := oneSnapshot(t, sub); len(snap.Sessions) != 0 {
		t.Fatalf("setup: snapshot = %+v, want no session", snap.Sessions)
	}
	r.round()
	pidAncestorIncludesFn = func(int, int) bool { return true }
	r.round()
	got := (&workerRig{m: r.m, clock: r.clock, sub: sub}).drain(t)
	wantOneEmit(t, "once the frame is readable", got, "code-work", "running", "mod")
}
