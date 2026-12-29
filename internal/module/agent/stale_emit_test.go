package agent

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
)

// countSnapshots counts the batched pane listings from here on.
func (r *workerRig) countSnapshots() *atomic.Int64 {
	var n atomic.Int64
	r.m.tmux.(*tmux.FakeExecutor).SetReadHook(func(_ context.Context, op tmux.ReadOp, _ string) error {
		if op == tmux.ReadListPanePlacements {
			n.Add(1)
		}
		return nil
	})
	return &n
}

// announce runs the sweep's last step over every stored frame.
func (r *workerRig) announce(t *testing.T) {
	t.Helper()
	frames, err := r.m.frames.ListAll()
	if err != nil {
		t.Fatal(err)
	}
	r.m.announceStale(frames, r.clock.Now())
}

// wantStale checks the emits: "status" or "status+stale" of each, in order.
func wantStale(t *testing.T, what string, got []emitted, want string) {
	t.Helper()
	out := make([]string, len(got))
	for i, e := range got {
		out[i] = e.Ev.Status
		if e.Ev.StaleMs > 0 {
			out[i] += "+stale"
		}
	}
	if g := strings.Join(out, " "); g != want {
		t.Fatalf("%s: emits [%s], want [%s]", what, g, want)
	}
}

// silentFrame is the rig's sender frame, running and unheard of for 40m.
func silentFrame(t *testing.T, r *workerRig) store.Frame {
	t.Helper()
	return r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
}

func TestStaleEmit_SweepSendsOnce(t *testing.T) {
	r := staleRig(t)
	stageSweep(t) // after the rig, which stages its own process world
	seeded, err := r.m.frames.ListAll()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range seeded {
		if _, err := r.m.frames.DeleteIfUnchanged(f.FrameID, f.LastSeenAt); err != nil {
			t.Fatal(err)
		}
	}
	r.runningFrame(t, 1, "s", true, 40*time.Minute)

	r.sweep(t)
	got := r.drain(t)
	wantStale(t, "crossing", got, "running+stale")
	if e := got[0].Ev; e.StaleMs != (40 * time.Minute).Milliseconds() {
		t.Fatalf("stale_ms = %d", e.StaleMs)
	}
	if got[0].Ev.RawEventName != "stale" || got[0].Session != "code-work" {
		t.Fatalf("emit = %+v", got[0])
	}
	n := r.countSnapshots()
	for range 3 {
		r.advance(sweepInterval)
		r.announce(t)
	}
	wantStale(t, "unchanged", r.drain(t), "")
	if n.Load() != 0 {
		t.Fatalf("%d pane listings with nothing pending", n.Load())
	}
}

func TestStaleEmit_NoChangeListsNoPanes(t *testing.T) {
	r := staleRig(t)
	r.runningFrame(t, 200, hookBgStart, true, time.Minute)
	n := r.countSnapshots()
	r.announce(t)
	if n.Load() != 0 {
		t.Fatalf("%d pane listings", n.Load())
	}
	wantStale(t, "fresh", r.drain(t), "")
}

func TestStaleEmit_RetriesUntilSent(t *testing.T) {
	sessions := []session.SessionInfo{{Code: "code-work", Name: "work"}}
	cases := []struct {
		name        string
		break_, fix func(*testing.T, *workerRig)
	}{
		{"projection read fails",
			func(t *testing.T, r *workerRig) {
				r.m.listFramesFn = func() ([]store.Frame, error) { return nil, errors.New("db") }
			},
			func(t *testing.T, r *workerRig) { r.m.listFramesFn = nil }},
		{"session code unresolved",
			func(t *testing.T, r *workerRig) {
				r.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{}}
			},
			func(t *testing.T, r *workerRig) { r.m.sessions = &fakeSessionProvider{sessions: sessions} }},
		{"pane listing times out",
			func(t *testing.T, r *workerRig) {
				orig := paneSnapshotTimeout
				paneSnapshotTimeout = 30 * time.Millisecond
				t.Cleanup(func() { paneSnapshotTimeout = orig })
				r.m.tmux.(*tmux.FakeExecutor).SetReadHook(tmux.BlockReadsUntil(nil, nil))
			},
			func(_ *testing.T, r *workerRig) {
				paneSnapshotTimeout = 2 * time.Second
				r.m.tmux.(*tmux.FakeExecutor).SetReadHook(nil)
			}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := staleRig(t)
			silentFrame(t, r)
			c.break_(t, r)
			r.announce(t)
			wantStale(t, "broken", r.drain(t), "")
			c.fix(t, r)
			r.announce(t)
			wantStale(t, "recovered", r.drain(t), "running+stale")
			r.announce(t)
			wantStale(t, "after", r.drain(t), "")
		})
	}
}

// The projection reads a cached pane listing: one older than the move must not settle the change.
func TestStaleEmit_APaneThatJustMovedSession(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	if _, err := r.m.frames.Upsert(store.Frame{
		PaneID: "%7", AgentType: "cc", PID: 300, PPID: 1, ProcessStartTime: "s7",
		Status: agentpkg.StatusIdle, Verified: true, StartedAt: 1, LastSeenAt: r.clock.Now().UnixNano(),
	}); err != nil {
		t.Fatal(err)
	}
	fake := r.m.tmux.(*tmux.FakeExecutor)
	r.m.paneSnapTTL = time.Hour
	fake.SetPaneSessionName("%5", "other")
	r.m.emitSessionState("work", "mod", nil)
	wantStale(t, "before the move", r.drain(t), "idle")
	fake.SetPaneSessionName("%5", "work")
	r.announce(t)
	wantStale(t, "after the move", r.drain(t), "running+stale")
}

// everyOtherList resolves names on odd listings only.
type everyOtherList struct {
	*fakeSessionProvider
	n int
}

func (s *everyOtherList) ListSessions() ([]session.SessionInfo, error) {
	if s.n++; s.n%2 == 0 {
		return []session.SessionInfo{}, nil
	}
	return s.fakeSessionProvider.ListSessions()
}

func TestStaleEmit_TheCodeIsResolvedOnce(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	r.m.sessions = &everyOtherList{fakeSessionProvider: r.m.sessions.(*fakeSessionProvider)}
	r.announce(t)
	wantStale(t, "crossing", r.drain(t), "running+stale")
}

func TestStaleEmit_AGoneFrameIsDropped(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	r.m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{}}
	r.announce(t)
	r.m.announceStale(nil, r.clock.Now())
	r.m.modMu.Lock()
	defer r.m.modMu.Unlock()
	if len(r.m.stalePending) != 0 {
		t.Fatalf("stalePending = %v", r.m.stalePending)
	}
}

func TestStaleEmit_ANewHookClearsIt(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	r.announce(t)
	wantStale(t, "marked", r.drain(t), "running+stale")

	r.ccHook(t, "PdxPreToolUse", map[string]any{"tool_name": "Bash"})
	r.announce(t)
	wantStale(t, "after a hook", r.drain(t), "running")

	r.advance(staleAfter + time.Second)
	r.announce(t)
	wantStale(t, "silent again", r.drain(t), "running+stale")
}

// Evidence newer than the judgement drops the field before the next judgement.
func TestStaleEmit_NewerEvidenceBeforeTheNextSweep(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	r.announce(t)
	r.ccHook(t, "PdxPreToolUse", map[string]any{"tool_name": "Bash"})
	r.advance(time.Second)
	p, err := r.m.projectionForSession("work")
	if err != nil || p == nil || p.StaleMs != 0 {
		t.Fatalf("projection = %+v, %v", p, err)
	}
}

func TestStaleEmit_Representative(t *testing.T) {
	r := staleRig(t)
	stale := silentFrame(t, r)
	other := func(status agentpkg.Status, startedAt int64) store.Frame {
		f, err := r.m.frames.Upsert(store.Frame{
			PaneID: "%7", AgentType: "cc", PID: 300, PPID: 1, ProcessStartTime: "s7",
			Status: status, Verified: true,
			StartedAt: startedAt, LastSeenAt: r.clock.Now().UnixNano(), SessionID: "sid7",
		})
		if err != nil {
			t.Fatal(err)
		}
		return f
	}
	rep := func(what, pane string, marked bool) {
		t.Helper()
		p, err := r.m.projectionForSession("work")
		if err != nil || p == nil || p.PaneID != pane || (p.StaleMs > 0) != marked {
			t.Fatalf("%s: representative = %+v, %v; want %s stale=%v", what, p, err, pane, marked)
		}
	}
	// Equal ranks go to the newer start: so the idle one is newer than the stale one, the running one older.
	idle := other(agentpkg.StatusIdle, 100)
	r.announce(t)
	wantStale(t, "over idle", r.drain(t), "running+stale")
	rep("over idle", stale.PaneID, true)

	if _, err := r.m.frames.DeleteIfUnchanged(idle.FrameID, idle.LastSeenAt); err != nil {
		t.Fatal(err)
	}
	f := other(agentpkg.StatusRunning, 10)
	rep("under running", "%7", false)

	if _, err := r.m.frames.DeleteIfUnchanged(f.FrameID, f.LastSeenAt); err != nil {
		t.Fatal(err)
	}
	rep("the running one gone", stale.PaneID, true)
}

func TestStaleEmit_Snapshot(t *testing.T) {
	r := staleRig(t)
	silentFrame(t, r)
	// Before the first judgement, as after a restart.
	r.m.sendSnapshot(r.sub)
	wantStale(t, "before", r.drain(t), "running")
	r.announce(t)
	r.drain(t)
	r.m.sendSnapshot(r.sub)
	wantStale(t, "after", r.drain(t), "running+stale")
}

// The agents this is for have no mod: the overlay's early outs must not skip it.
func TestStaleEmit_CodexWithNoModStreamEver(t *testing.T) {
	r := staleRig(t)
	r.m.modOverlayOn.Store(false)
	f, err := r.m.frames.Upsert(store.Frame{
		PaneID: "%6", AgentType: "codex", PID: 400, PPID: 1, ProcessStartTime: "s6",
		Status: agentpkg.StatusRunning, Verified: true,
		StartedAt: 1, LastSeenAt: r.clock.Now().Add(-40 * time.Minute).UnixNano(),
	})
	if err != nil {
		t.Fatal(err)
	}
	r.m.announceStale([]store.Frame{f}, r.clock.Now())
	got := r.drain(t)
	wantStale(t, "codex", got, "running+stale")
	if got[0].Session != "code-other" || got[0].Ev.AgentType != "codex" {
		t.Fatalf("emit = %+v", got[0])
	}
}

func TestStaleEmit_OnlyRunningCarriesIt(t *testing.T) {
	n := agentpkg.NormalizedEvent{Status: string(agentpkg.StatusIdle), StaleMs: 1}
	clampTurnFields(&n)
	if n.StaleMs != 0 {
		t.Fatalf("stale_ms = %d on an idle light", n.StaleMs)
	}
	b, err := json.Marshal(n)
	if err != nil || strings.Contains(string(b), "stale_ms") {
		t.Fatalf("wire = %s, %v", b, err)
	}
}
