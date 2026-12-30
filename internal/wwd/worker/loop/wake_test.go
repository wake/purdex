package loop

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/wwd/run"
	"github.com/wake/purdex/internal/wwd/wire"
)

// #4440: a closed laptop wakes for a moment, claims a job and goes back to sleep with it.

func TestSleptBetween(t *testing.T) {
	base := time.Date(2026, 12, 30, 20, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		name             string
		wall, mono, want time.Duration
	}{
		{"an ordinary round", 2 * time.Second, 2 * time.Second, 0},
		{"a long round, awake", 5 * time.Minute, 5 * time.Minute, 0},
		{"just under the gap", 2*time.Second + sleepGap - 1, 2 * time.Second, 0},
		{"the gap itself", 2*time.Second + sleepGap, 2 * time.Second, sleepGap},
		{"a sleep", 15 * time.Minute, 2 * time.Second, 15*time.Minute - 2*time.Second},
		{"a small clock adjustment", 3 * time.Second, 2 * time.Second, 0},
		{"the clock set back", -time.Hour, 2 * time.Second, 0},
		{"the clock set forward", time.Hour, 0, time.Hour},
	} {
		a := clockSample{wall: base, mono: time.Hour}
		b := clockSample{wall: base.Add(c.wall), mono: time.Hour + c.mono}
		if got := sleptBetween(a, b); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// A wall time that still carries Go's monotonic reading would be compared by it, and no sleep would ever show.
func TestTheSystemClocksWallTimeHasNoMonotonicReading(t *testing.T) {
	wall, _ := New(Config{}).cfg.Clock()
	if strings.Contains(wall.String(), "m=") {
		t.Fatalf("wall time %v carries a monotonic reading", wall)
	}
}

// machine is a pair of clocks a test moves: awake moves both, asleep only the wall clock.
type machine struct {
	wall time.Time
	mono time.Duration
}

func (m *machine) awake(d time.Duration)  { m.wall, m.mono = m.wall.Add(d), m.mono+d }
func (m *machine) asleep(d time.Duration) { m.wall = m.wall.Add(d) }

func newWakeRig(t *testing.T, c *fakeConn) (*rig, *machine) {
	t.Helper()
	r, m := newRig(t, c), &machine{wall: time.Date(2026, 12, 30, 20, 0, 0, 0, time.UTC)}
	r.loop.cfg.Clock = func() (time.Time, time.Duration) { return m.wall, m.mono }
	r.loop.cfg.Logf = func(f string, a ...any) { r.mu.Lock(); r.logs = append(r.logs, fmt.Sprintf(f, a...)); r.mu.Unlock() }
	r.ex.run = blockUntilDone
	t.Cleanup(func() { r.loop.stopAll(context.Background(), "test") })
	return r, m
}

func (r *rig) wakeLogs() (out []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, l := range r.logs {
		if strings.HasPrefix(l, "worker: the machine ") {
			out = append(out, l)
		}
	}
	return out
}

func wantClaims(t *testing.T, c *fakeConn, when string, n int) {
	t.Helper()
	if claims, _, _ := c.seen(); len(claims) != n {
		t.Fatalf("%s: claims %v, want %d", when, claims, n)
	}
}

func TestNoJobIsTakenUntilTheMachineHasBeenAwakeForAWhile(t *testing.T) {
	c := newConn("mlab")
	r, m := newWakeRig(t, c)
	r.round() // the first sample, with nothing queued
	c.jobs["a"] = qjob("a", wire.ClassDev, 0)

	m.asleep(15 * time.Minute)
	r.round()
	wantClaims(t, c, "just awake", 0)
	m.awake(wakeSettle - time.Second)
	r.round()
	wantClaims(t, c, "a second too early", 0)
	m.awake(time.Second)
	r.round()
	wantClaims(t, c, "after the wait", 1)

	want := []string{
		"worker: the machine slept for 900 s; no new jobs until it has been awake for 180 s",
		"worker: the machine has been awake for 180 s; taking new jobs again",
	}
	if got := r.wakeLogs(); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("logs %q, want one line in and one out: %q", got, want)
	}
}

func TestAnotherSleepStartsTheWaitAgain(t *testing.T) {
	c := newConn("mlab")
	r, m := newWakeRig(t, c)
	r.round()
	c.jobs["a"] = qjob("a", wire.ClassDev, 0)
	m.asleep(15 * time.Minute)
	r.round()
	m.awake(2 * time.Minute)
	m.asleep(15 * time.Minute)
	r.round()
	m.awake(2 * time.Minute) // 4 minutes awake in all, 2 without a break
	r.round()
	wantClaims(t, c, "2 minutes after the second sleep", 0)
	m.awake(time.Minute)
	r.round()
	wantClaims(t, c, "3 minutes after it", 1)
}

func TestAClockSetBackDoesNotStopTheWorkerNorItsWait(t *testing.T) {
	c := newConn("mlab")
	r, m := newWakeRig(t, c)
	r.round()
	c.jobs["a"] = qjob("a", wire.ClassDev, 0)
	m.asleep(-time.Hour)
	r.round()
	wantClaims(t, c, "after the clock was set back", 1)

	c2 := newConn("mlab")
	r, m = newWakeRig(t, c2)
	r.round()
	c2.jobs["a"] = qjob("a", wire.ClassDev, 0)
	m.asleep(15 * time.Minute)
	r.round()
	m.asleep(-time.Hour)
	m.awake(wakeSettle)
	r.round()
	wantClaims(t, c2, "awake long enough, with the clock set back meanwhile", 1)
}

// The machine can fall asleep while a round reads the queues; what it read is not claimed when it wakes.
func TestASleepInTheMiddleOfARoundStopsItsClaim(t *testing.T) {
	c := newConn("mlab", qjob("a", wire.ClassDev, 0))
	r, m := newWakeRig(t, c)
	c.onQueued = func() { m.asleep(15 * time.Minute) }
	r.round()
	wantClaims(t, c, "asleep between the reading and the claim", 0)
	if w := r.loop.Waiting(); w != nil {
		t.Errorf("the facts are told %+v waits for a worker that takes nothing", w)
	}
}

// Only new jobs wait: a running one keeps its lease renewed, is still told in the facts (Running), and its result is delivered.
func TestARunningJobGoesOnWhileTheWorkerWaits(t *testing.T) {
	c := newConn("mlab", qjob("a", wire.ClassDev, 0))
	r, m := newWakeRig(t, c)
	end := make(chan struct{})
	r.ex.run = func(ctx context.Context, _ wire.Job) run.Result {
		select {
		case <-end:
			return run.Result{Outcome: run.Exited}
		case <-ctx.Done():
			return run.Result{Outcome: run.Cancelled, ExitCode: -1}
		}
	}
	r.round()
	wantClaims(t, c, "before the sleep", 1)
	c.mu.Lock()
	c.jobs["b"] = qjob("b", wire.ClassDev, 0)
	c.mu.Unlock()

	m.asleep(15 * time.Minute)
	r.round()
	beats := func() int { c.mu.Lock(); defer c.mu.Unlock(); return c.heartbeats }
	before := beats()
	waitFor(t, "the lease to be renewed during the wait", func() bool { return beats() >= before+2 })
	r.round() // two renewals after the claim, so past the Settle pause: only the wait keeps b from being taken
	if n := r.loop.Running(); n != 1 {
		t.Errorf("the facts are told %d running jobs, want 1", n)
	}
	if w := r.loop.Waiting(); w != nil {
		t.Errorf("the facts are told %+v waits for a worker that takes nothing", w)
	}
	close(end)
	waitFor(t, "the result", func() bool { _, _, n := c.seen(); return n == 1 })
	wantClaims(t, c, "during the wait", 1)
	if _, releases, _ := c.seen(); len(releases) != 0 {
		t.Errorf("the running job was given back: %v", releases)
	}
}

// The owner still gets the machine back while the worker waits.
func TestTheOwnerIsFollowedWhileTheWorkerWaits(t *testing.T) {
	c := newConn("mlab", qjob("a", wire.ClassDev, 0))
	r, m := newWakeRig(t, c)
	r.set(func(st *wire.WorkerSettings, f *wire.Facts) { st.OwnerRule, f.Owner = "air26", &wire.OwnerState{} })
	r.round()
	wantClaims(t, c, "before the sleep", 1)
	m.asleep(15 * time.Minute)
	r.set(func(_ *wire.WorkerSettings, f *wire.Facts) { f.Owner = &wire.OwnerState{Active: true, Reason: "hid"} })
	r.round()
	if _, releases, _ := c.seen(); len(releases) != 1 {
		t.Fatalf("releases %v: want the running job given back to the queue", releases)
	}
}
