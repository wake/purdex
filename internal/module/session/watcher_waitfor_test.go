package session

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// scriptedWaitFor is a waitForFn the test drives: each call is reported on calls and returns what the test sends on
// results, or ctx's error once the watcher stops. It stands in for `tmux wait-for` (#4239).
type scriptedWaitFor struct {
	calls   chan struct{}
	results chan error
}

func newScriptedWaitFor(mod *SessionModule) *scriptedWaitFor {
	w := &scriptedWaitFor{calls: make(chan struct{}, 16), results: make(chan error)}
	mod.waitForFn = func(ctx context.Context) error {
		w.calls <- struct{}{}
		select {
		case err := <-w.results:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return w
}

func (w *scriptedWaitFor) called(t *testing.T, within time.Duration, why string) {
	t.Helper()
	select {
	case <-w.calls:
	case <-time.After(within):
		t.Fatalf("no wait-for call within %v: %s", within, why)
	}
}

func (w *scriptedWaitFor) notCalled(t *testing.T, for_ time.Duration, why string) {
	t.Helper()
	select {
	case <-w.calls:
		t.Fatalf("a wait-for call within %v: %s", for_, why)
	case <-time.After(for_):
	}
}

func startScriptedWatcher(t *testing.T) (*SessionModule, *scriptedWaitFor, func() []string) {
	t.Helper()
	mod, fake, events := newWatcherTestModule(t)
	fake.AddSession("s1", "/tmp")
	w := newScriptedWaitFor(mod)
	sub := events.AddTestSubscriber()
	t.Cleanup(func() { events.RemoveTestSubscriber(sub) })
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); _ = mod.Stop(context.Background()) })
	require.NoError(t, mod.Start(ctx))
	w.called(t, 2*time.Second, "the watcher starts waiting")
	drainTypes(t, sub) // whatever Start sent
	return mod, w, func() []string { return drainTypes(t, sub) }
}

// A signalled wait-for (it returned nil) broadcasts the session list, then the loop waits again.
func TestWatcherWaitFor_SignalBroadcastsAndWaitsAgain(t *testing.T) {
	mod, w, frames := startScriptedWatcher(t)
	expireDebounce(mod)
	w.results <- nil
	assert.Contains(t, frames(), "sessions", "a signal pushes the list")
	w.called(t, time.Second, "the loop waits again after a signal")
}

// A failed wait-for (no server, say) is retried after a second, and broadcasts nothing.
func TestWatcherWaitFor_ErrorRetriesAfterASecond(t *testing.T) {
	mod, w, frames := startScriptedWatcher(t)
	expireDebounce(mod)
	w.results <- errors.New("no server running")
	assert.NotContains(t, frames(), "sessions", "an error is not a signal")
	w.notCalled(t, 700*time.Millisecond, "the retry waits a second")
	w.called(t, time.Second, "the loop retries")
}

// The gate pauses the loop during the retry wait (tmux went down) and resumes it (back up).
func TestWatcherWaitFor_GatePausesAndResumes(t *testing.T) {
	mod, w, _ := startScriptedWatcher(t)
	w.results <- errors.New("no server running")
	mod.waitForGate <- false
	w.notCalled(t, 1500*time.Millisecond, "paused: no retry after the second")
	mod.waitForGate <- true
	w.called(t, time.Second, "resumed")
}
