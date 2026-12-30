package loop

import "time"

const (
	// wakeSettle is how long the machine must have been awake without a break before the worker takes new jobs again. A closed laptop wakes by
	// itself for a moment many times a night, and a job claimed then is lost when it goes back to sleep (#4440): the longest such wake seen
	// on air26 in the night of 2026-12-30 was about 2 minutes, so 3 minutes is past them.
	wakeSettle = 3 * time.Minute
	// sleepGap is how much further the wall clock must have moved than the monotonic one between two samples to count as a sleep. It is well
	// above what a clock adjustment does in a round (2 s apart) and well below the lease (60 s, renewed every 15 s): a shorter sleep costs no job.
	sleepGap = 10 * time.Second
)

// clockSample is the two clocks read at one moment. The monotonic one stands still while the machine sleeps (macOS: mach_absolute_time,
// Linux: CLOCK_MONOTONIC), the wall clock does not.
type clockSample struct {
	wall time.Time
	mono time.Duration
}

// sleptBetween is how long the machine slept between two samples, 0 when it did not. A wall clock that was set back is not a sleep; one
// that was set forward by sleepGap or more cannot be told from one and counts.
func sleptBetween(a, b clockSample) time.Duration {
	if gap := b.wall.Sub(a.wall) - (b.mono - a.mono); gap >= sleepGap {
		return gap
	}
	return 0
}

// systemClock is Config.Clock on a real host. The wall time has its monotonic reading stripped: with it, Sub would compare the monotonic
// clocks and no sleep would ever show.
func systemClock() func() (time.Time, time.Duration) {
	start := time.Now()
	return func() (time.Time, time.Duration) {
		now := time.Now()
		return now.Round(0), now.Sub(start)
	}
}

// wakeState is what the loop's goroutine keeps between samples.
type wakeState struct {
	last       clockSample
	sampled    bool
	settling   bool
	awakeSince time.Duration // the monotonic time of the sample that showed the last sleep
}

// settlingAfterSleep samples the clocks and says whether the machine has slept too recently for the worker to take a new job. Another sleep
// starts the wait again. Only the loop's goroutine calls it.
func (l *Loop) settlingAfterSleep() bool {
	wall, mono := l.cfg.Clock()
	now, w := clockSample{wall, mono}, &l.wake
	slept := time.Duration(0)
	if w.sampled {
		slept = sleptBetween(w.last, now)
	}
	w.last, w.sampled = now, true
	switch {
	case slept > 0:
		w.settling, w.awakeSince = true, mono
		l.cfg.Logf("worker: the machine slept for %.0f s; no new jobs until it has been awake for %.0f s", slept.Seconds(), wakeSettle.Seconds())
	case w.settling && mono-w.awakeSince >= wakeSettle:
		w.settling = false
		l.cfg.Logf("worker: the machine has been awake for %.0f s; taking new jobs again", (mono - w.awakeSince).Seconds())
	}
	return w.settling
}
