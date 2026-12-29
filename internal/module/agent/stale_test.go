package agent

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/modevents"
	"github.com/wake/purdex/internal/store"
)

func TestIsStale(t *testing.T) {
	now := modT0.Add(time.Hour)
	old := now.Add(-staleAfter - time.Second)
	first := now.Add(-staleStartGrace)
	cases := []struct {
		name        string
		status      agentpkg.Status
		modLive     bool
		last, first time.Time
		want        bool
	}{
		{"30m1s", agentpkg.StatusRunning, false, old, first, true},
		{"exactly 30m", agentpkg.StatusRunning, false, now.Add(-staleAfter), first, false},
		{"waiting", agentpkg.StatusWaiting, false, old, first, false},
		{"idle", agentpkg.StatusIdle, false, old, first, false},
		{"error", agentpkg.StatusError, false, old, first, false},
		{"live mod", agentpkg.StatusRunning, true, old, first, false},
		{"1m59s after the first sweep", agentpkg.StatusRunning, false, old, now.Add(-staleStartGrace + time.Second), false},
		{"last after now", agentpkg.StatusRunning, false, now.Add(time.Second), first, false},
	}
	for _, c := range cases {
		if got := isStale(c.status, c.modLive, c.last, c.first, now); got != c.want {
			t.Errorf("%s: isStale = %v, want %v", c.name, got, c.want)
		}
	}
}

// staleRig is a worker rig past the start grace, with running frames.
func staleRig(t *testing.T) *workerRig {
	t.Helper()
	r := outcomeRig(t)
	r.m.judgeStale(nil, r.clock.Now(), r.clock.Now())
	r.advance(staleStartGrace)
	return r
}

// runningFrame is a running root frame on %5 last written ago before now.
func (r *workerRig) runningFrame(t *testing.T, pid int, start string, verified bool, ago time.Duration) store.Frame {
	t.Helper()
	f, err := r.m.frames.Upsert(store.Frame{
		PaneID: "%5", AgentType: "cc", PID: pid, PPID: 1, ProcessStartTime: start,
		Status: agentpkg.StatusRunning, Verified: verified,
		StartedAt: 50, LastSeenAt: r.clock.Now().Add(-ago).UnixNano(), SessionID: modSID1,
	})
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// judge runs one judgement of the frames as stored and reports whether f is marked.
func (r *workerRig) judge(t *testing.T, f store.Frame) bool {
	t.Helper()
	got, err := r.m.frames.GetByIdentity(f.PaneID, f.PID, f.ProcessStartTime)
	if err != nil || got == nil {
		t.Fatalf("GetByIdentity = %+v, %v", got, err)
	}
	now := r.clock.Now()
	r.m.judgeStale([]store.Frame{*got}, now, now)
	return r.marked(f.FrameID)
}

func (r *workerRig) marked(frameID string) bool {
	r.m.modMu.Lock()
	defer r.m.modMu.Unlock()
	_, ok := r.m.staleSince[frameID]
	return ok
}

func TestStale_PreToolUseIsEvidence(t *testing.T) {
	r := staleRig(t)
	// The same sender hookBgBody names.
	f := r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
	if !r.judge(t, f) {
		t.Fatal("a silent running frame is not marked")
	}
	r.ccHook(t, "PdxPreToolUse", map[string]any{"tool_name": "Bash"})
	if r.judge(t, f) {
		t.Fatal("still marked after a PreToolUse")
	}
}

func TestStale_AModThatJustDropped(t *testing.T) {
	r := staleRig(t)
	f := r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
	r.modRunning()
	r.advance(time.Minute) // past LiveWindow
	if r.judge(t, f) {
		t.Fatal("marked with a stream heard from a minute ago")
	}
	r.m.modMu.Lock()
	r.m.dropModStreamLocked(modStrm)
	r.m.modMu.Unlock()
	if r.judge(t, f) {
		t.Fatal("marked once the stream was dropped")
	}
	r.advance(staleAfter)
	if !r.judge(t, f) {
		t.Fatal("never marked after the drop")
	}
}

// A /clear moves the stream to another sid; what it last said of the old one still counts.
func TestStale_AStreamThatMovedToAnotherSID(t *testing.T) {
	r := staleRig(t)
	f := r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
	r.modRunning()
	feedMod(r.m, modStrm, modEv(modSID2, modevents.TypeHeartbeat, `{}`))
	if r.judge(t, f) {
		t.Fatal("marked right after its mod reported")
	}
	r.advance(staleAfter + time.Second)
	if !r.judge(t, f) {
		t.Fatal("never marked after the move")
	}
}

func TestStale_ALiveModKeepsItUnmarked(t *testing.T) {
	r := staleRig(t)
	f := r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
	r.modRunning()
	r.advance(staleAfter + time.Minute)
	r.modSeq(3, modevents.TypeHeartbeat, `{}`)
	if r.judge(t, f) {
		t.Fatal("marked under a live stream")
	}
}

func TestStale_ReportsChanges(t *testing.T) {
	r := staleRig(t)
	f := r.runningFrame(t, 200, hookBgStart, true, 40*time.Minute)
	ids := func() []string {
		var out []string
		now := r.clock.Now()
		for _, c := range r.m.judgeStale([]store.Frame{f}, now, now) {
			out = append(out, c.FrameID)
		}
		return out
	}
	if got := ids(); !slices.Equal(got, []string{f.FrameID}) {
		t.Fatalf("on marking: %v", got)
	}
	if got := ids(); len(got) != 0 {
		t.Fatalf("unchanged: %v", got)
	}
	f.Status = agentpkg.StatusIdle
	if got := ids(); !slices.Equal(got, []string{f.FrameID}) {
		t.Fatalf("on unmarking: %v", got)
	}
}

func TestStale_ANewFrameDuringTheSweepKeepsItsEvidence(t *testing.T) {
	r := staleRig(t)
	gone := hookSender{pane: "%5", pid: 1, start: "a"}
	born := hookSender{pane: "%5", pid: 2, start: "b"}
	listedAt := r.clock.Now()
	r.m.modMu.Lock()
	r.m.hookSeen[gone], r.m.modSeen["gone"] = listedAt.Add(-time.Second), listedAt.Add(-time.Second)
	r.m.hookSeen[born], r.m.modSeen["born"] = listedAt.Add(time.Second), listedAt.Add(time.Second)
	r.m.staleSince["gone"] = listedAt
	r.m.modMu.Unlock()

	r.m.judgeStale(nil, listedAt, listedAt.Add(2*time.Second))

	r.m.modMu.Lock()
	defer r.m.modMu.Unlock()
	if _, ok := r.m.hookSeen[born]; !ok || len(r.m.hookSeen) != 1 {
		t.Errorf("hookSeen = %v, want only the new sender", r.m.hookSeen)
	}
	if _, ok := r.m.modSeen["born"]; !ok || len(r.m.modSeen) != 1 {
		t.Errorf("modSeen = %v, want only the new sid", r.m.modSeen)
	}
	if len(r.m.staleSince) != 0 {
		t.Errorf("staleSince = %v, want empty", r.m.staleSince)
	}
}

// stageSweep replaces the process world: pid 2 is dead, pid 3 was reused.
func stageSweep(t *testing.T) {
	t.Helper()
	alive, start, snap := isPidAliveFn, processStartTimeFn, snapshotProcessesFn
	t.Cleanup(func() { isPidAliveFn, processStartTimeFn, snapshotProcessesFn = alive, start, snap })
	isPidAliveFn = func(pid int) bool { return pid != 2 }
	processStartTimeFn = func(pid int) (string, error) {
		if pid == 3 {
			return "reused", nil
		}
		return "s", nil
	}
	snapshotProcessesFn = func(context.Context) (procTable, error) { return nil, errors.New("no table") }
}

func (r *workerRig) sweep(t *testing.T) {
	t.Helper()
	if err := r.m.sweepOnce(); err != nil {
		t.Fatal(err)
	}
}

func TestStale_TheSetSweepClearsIsUnchanged(t *testing.T) {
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
	stale := r.runningFrame(t, 1, "s", true, 40*time.Minute)
	r.runningFrame(t, 2, "s", true, 40*time.Minute)
	r.runningFrame(t, 3, "s", true, 40*time.Minute)
	fresh := r.runningFrame(t, 4, "s", true, time.Minute)

	r.sweep(t)

	left, err := r.m.frames.ListAll()
	if err != nil {
		t.Fatal(err)
	}
	var pids []int
	for _, f := range left {
		pids = append(pids, f.PID)
	}
	slices.Sort(pids)
	if !slices.Equal(pids, []int{1, 4}) {
		t.Fatalf("frames left = %v, want [1 4]", pids)
	}
	if !r.marked(stale.FrameID) || r.marked(fresh.FrameID) {
		t.Fatalf("marked: stale=%v fresh=%v", r.marked(stale.FrameID), r.marked(fresh.FrameID))
	}
}

func TestStale_AnUnverifiedFrameIsNeverJudged(t *testing.T) {
	r := staleRig(t)
	stageSweep(t) // after the rig, which stages its own process world
	f := r.runningFrame(t, 1, "s", false, 40*time.Minute)
	r.sweep(t)
	if r.marked(f.FrameID) {
		t.Fatal("an unverified frame is marked")
	}
}

// The sweep keeps a frame whose start time cannot be read; that is no ground for a mark, nor for taking one off.
func TestStale_AnUnreadableIdentityChangesNoMark(t *testing.T) {
	r := staleRig(t)
	stageSweep(t)
	readable := processStartTimeFn
	unreadable := func(int) (string, error) { return "", errors.New("ps") }
	f := r.runningFrame(t, 1, "s", true, 40*time.Minute)
	for i, step := range []struct {
		read func(int) (string, error)
		want bool
	}{{unreadable, false}, {readable, true}, {unreadable, true}} {
		processStartTimeFn = step.read
		r.sweep(t)
		if got := r.marked(f.FrameID); got != step.want {
			t.Fatalf("step %d: marked = %v, want %v", i, got, step.want)
		}
	}
}
