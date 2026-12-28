package session

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
	"github.com/wake/purdex/internal/tmux/control"
)

// fakeCtl is a controlEvents the test drives: send() delivers a notification, setState() changes State().
type fakeCtl struct {
	mu    sync.Mutex
	state control.State
	ch    chan control.Notification
	kicks atomic.Int32
	subs  []string
}

func newFakeCtl(st control.State) *fakeCtl {
	return &fakeCtl{state: st, ch: make(chan control.Notification, 64)}
}

func (f *fakeCtl) State() control.State {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}
func (f *fakeCtl) setState(s control.State) { f.mu.Lock(); f.state = s; f.mu.Unlock() }
func (f *fakeCtl) Notifications() (<-chan control.Notification, func()) {
	return f.ch, func() {}
}
func (f *fakeCtl) Subscribe(name, format string) {
	f.mu.Lock()
	f.subs = append(f.subs, name+"::"+format)
	f.mu.Unlock()
}
func (f *fakeCtl) Kick() { f.kicks.Add(1) }
func (f *fakeCtl) send(name string, args ...string) {
	f.ch <- control.Notification{Name: name, Args: args}
}

// ctlWait is a waitForFn that blocks on its ctx, counting calls and ctx cancellations.
type ctlWait struct {
	calls     chan struct{}
	cancelled atomic.Int32
}

func (w *ctlWait) fn(ctx context.Context) error {
	w.calls <- struct{}{}
	<-ctx.Done()
	w.cancelled.Add(1)
	return ctx.Err()
}

func (w *ctlWait) called(t *testing.T, within time.Duration, why string) {
	t.Helper()
	select {
	case <-w.calls:
	case <-time.After(within):
		t.Fatalf("no wait-for call within %v: %s", within, why)
	}
}

func (w *ctlWait) notCalled(t *testing.T, d time.Duration, why string) {
	t.Helper()
	select {
	case <-w.calls:
		t.Fatalf("a wait-for call within %v: %s", d, why)
	case <-time.After(d):
	}
}

// startCtlWatcher starts a watcher on a fake control connection; waitForFn blocks on its ctx and reports each call.
func startCtlWatcher(t *testing.T, st control.State, tune func(*SessionModule)) (*SessionModule, *fakeCtl, *ctlWait, func() []sessionsFrame) {
	t.Helper()
	mod, fake, events := newWatcherTestModule(t)
	fake.AddSession("s1", "/tmp")
	ctl := newFakeCtl(st)
	mod.ctl = ctl
	w := &ctlWait{calls: make(chan struct{}, 16)}
	mod.waitForFn = w.fn
	if tune != nil {
		tune(mod)
	}
	sub := events.AddTestSubscriber()
	t.Cleanup(func() { events.RemoveTestSubscriber(sub) })
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); _ = mod.Stop(context.Background()) })
	require.NoError(t, mod.Start(ctx))
	w.called(t, 2*time.Second, "the watcher starts waiting")
	drainTypes(t, sub)
	return mod, ctl, w, func() []sessionsFrame { return drainSessionFrames(t, sub) }
}

func TestControl_EachNotificationBroadcastsOnce(t *testing.T) {
	mod, ctl, _, frames := startCtlWatcher(t, control.Connecting, nil)
	for _, n := range []control.Notification{
		{Name: "sessions-changed"}, {Name: "session-renamed"}, {Name: "unlinked-window-add"},
		{Name: "unlinked-window-close"}, {Name: "unlinked-window-renamed"}, {Name: "session-window-changed"},
		{Name: "subscription-changed", Args: []string{"topo"}},
	} {
		expireDebounce(mod)
		ctl.ch <- n
		assert.Len(t, frames(), 1, n.Name)
	}
	// Not a topology signal: ignored.
	expireDebounce(mod)
	ctl.send("pane-mode-changed")
	ctl.send("subscription-changed", "other")
	assert.Empty(t, frames())
	// Debounce as before: a burst is one frame.
	expireDebounce(mod)
	ctl.send("sessions-changed")
	ctl.send("session-renamed")
	assert.Len(t, frames(), 1)
}

// A change that lands inside the 500ms debounce window is re-read when the window ends: while the connection is
// Ready there is no wait-for and the ticker is 30s, so a dropped last change would otherwise wait that long.
func TestControl_DebouncedChangeIsReadWhenTheWindowEnds(t *testing.T) {
	mod, ctl, _, frames := startCtlWatcher(t, control.Ready, nil)
	expireDebounce(mod)
	ctl.send("ready")
	require.Len(t, frames(), 1)
	expireDebounce(mod)
	ctl.send("sessions-changed")
	require.Len(t, frames(), 1)

	mod.tmux.(*tmux.FakeExecutor).AddSession("late", "/tmp")
	ctl.send("subscription-changed", "topo")
	var got []sessionsFrame
	require.Eventually(t, func() bool {
		got = append(got, frames()...)
		return len(got) > 0
	}, 2*time.Second, 10*time.Millisecond, "a trailing re-read after the window")
	assert.Len(t, got, 1, "one trailing re-read, not one per dropped notification")
	assert.Contains(t, got[len(got)-1].Value, "late")
}

// Before the connection is Ready, wait-for and the fast ticker still run, so the debounce drops duplicates as before.
func TestControl_DebounceDropsWithoutRereadWhileNotReady(t *testing.T) {
	mod, ctl, _, frames := startCtlWatcher(t, control.Connecting, nil)
	expireDebounce(mod)
	ctl.send("sessions-changed")
	require.Len(t, frames(), 1)
	ctl.send("session-renamed")
	time.Sleep(800 * time.Millisecond)
	assert.Empty(t, frames(), "no trailing re-read while wait-for still runs")
}

// The notification is only a "re-read" signal: nothing it carries reaches the broadcast.
func TestControl_NotificationContentIsNotData(t *testing.T) {
	mod, ctl, _, frames := startCtlWatcher(t, control.Connecting, nil)
	expireDebounce(mod)
	ctl.send("session-renamed", "$1", "FAKENAME")
	got := frames()
	require.Len(t, got, 1)
	assert.NotContains(t, got[0].Value, "FAKENAME")
	assert.Contains(t, got[0].Value, "s1")
	expireDebounce(mod)
	ctl.ch <- control.Notification{Name: "subscription-changed", Args: []string{"topo"}, Value: "FAKEVALUE"}
	got = frames()
	require.Len(t, got, 1)
	assert.NotContains(t, got[0].Value, "FAKEVALUE")
}

// A "ready" that arrives while State() is not Ready is a re-read signal only: it broadcasts, but neither parks nor cancels wait-for.
func TestControl_ReadyWhileNotReadyOnlyBroadcasts(t *testing.T) {
	mod, ctl, w, frames := startCtlWatcher(t, control.Connecting, nil)
	expireDebounce(mod)
	ctl.send("ready")
	assert.Len(t, frames(), 1)
	mod.wstate.mu.RLock()
	assert.False(t, mod.wstate.ctlReady)
	mod.wstate.mu.RUnlock()
	time.Sleep(300 * time.Millisecond)
	assert.Zero(t, w.cancelled.Load(), "the blocked wait-for was left alone")
}

// Ready cancels the blocked wait-for within a second, with no 1s retry and no extra broadcast, and keeps it parked;
// down reopens the gate.
func TestControl_ReadyParksWaitForAndDownResumes(t *testing.T) {
	mod, ctl, w, frames := startCtlWatcher(t, control.Ready, nil)
	expireDebounce(mod)
	ctl.send("ready")
	require.Eventually(t, func() bool { return w.cancelled.Load() == 1 }, time.Second, 10*time.Millisecond, "the blocked wait-for is cancelled")
	assert.Len(t, frames(), 1, "ready broadcasts once; the cancelled wait-for adds none")
	w.notCalled(t, 1500*time.Millisecond, "parked: no retry, no new wait-for")
	assert.Empty(t, frames(), "and nothing broadcast by the cancel")

	ctl.setState(control.Down)
	ctl.send("down")
	w.called(t, 2*time.Second, "down reopens the gate")
	mod.wstate.mu.RLock()
	assert.False(t, mod.wstate.ctlReady)
	mod.wstate.mu.RUnlock()
}

// A subscriber that lost notifications gets "ready" in place of the next one, so a lost "down" arrives as a "ready"
// while the connection is not Ready: that must reopen the gate, not leave wait-for parked on a dead connection.
func TestControl_ReadyStandInForLostDownReopensGate(t *testing.T) {
	mod, ctl, w, _ := startCtlWatcher(t, control.Ready, nil)
	ctl.send("ready")
	require.Eventually(t, func() bool { return w.cancelled.Load() == 1 }, time.Second, 10*time.Millisecond, "parked by ready")

	ctl.setState(control.Connecting)
	ctl.send("ready")
	w.called(t, 2*time.Second, "the stand-in ready reopens the gate")
	mod.wstate.mu.RLock()
	assert.False(t, mod.wstate.ctlReady)
	mod.wstate.mu.RUnlock()
}

// Interleaved gate writers: the last gate value always equals tmuxAlive && !ctlReady.
func TestControl_GateInterleaveEndsConsistent(t *testing.T) {
	mod, _, _ := newWatcherTestModule(t)
	mod.waitForGate = make(chan bool, 1)
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 300; j++ {
				switch i {
				case 0:
					mod.wstate.setCtlReady(j%2 == 0)
				case 1:
					mod.wstate.setTmuxAlive(j%3 != 0)
				case 2:
					mod.wstate.setCtlReady(j%5 == 0)
				}
				mod.applyWaitForGate()
			}
		}(i)
	}
	wg.Wait()
	mod.wstate.mu.RLock()
	want := mod.wstate.tmuxAlive && !mod.wstate.ctlReady
	mod.wstate.mu.RUnlock()
	select {
	case got := <-mod.waitForGate:
		assert.Equal(t, want, got)
	default:
		t.Fatal("no gate value was sent")
	}
}

func TestControl_KickOnRecoveryAndCreate(t *testing.T) {
	mod, _, _ := newTestModule(t)
	ctl := newFakeCtl(control.Ready)
	mod.ctl = ctl
	mod.waitForGate = make(chan bool, 1)
	mod.wstate.setTmuxAlive(false)
	mod.markServerUp()
	assert.EqualValues(t, 1, ctl.kicks.Load(), "markServerUp kicks once")
	_, err := mod.CreateSession("kick-1", t.TempDir())
	require.NoError(t, err)
	assert.EqualValues(t, 2, ctl.kicks.Load(), "a successful create kicks once")
}

// While Ready the reconcile ticker runs at the slow interval; down puts the fast one back.
func TestControl_TickerSlowWhileReadyFastWhenDown(t *testing.T) {
	mod, ctl, _, frames := startCtlWatcher(t, control.Ready, func(m *SessionModule) {
		m.pollFast, m.pollSlow = 50*time.Millisecond, 700*time.Millisecond
	})
	time.Sleep(200 * time.Millisecond) // Start's fast ticks settle the list hash
	expireDebounce(mod)
	ctl.send("ready")
	frames()
	mod.core.Tmux.(*tmux.FakeExecutor).AddSession("s2", "/tmp") // only a tick can notice this
	time.Sleep(400 * time.Millisecond)
	assert.Empty(t, frames(), "slow ticker: nothing within 400ms")
	require.Eventually(t, func() bool { return len(frames()) > 0 }, 2*time.Second, 50*time.Millisecond, "slow tick fires")

	ctl.setState(control.Down)
	ctl.send("down")
	time.Sleep(100 * time.Millisecond)
	mod.core.Tmux.(*tmux.FakeExecutor).AddSession("s3", "/tmp")
	require.Eventually(t, func() bool { return len(frames()) > 0 }, 400*time.Millisecond, 20*time.Millisecond, "fast tick after down")
}

func TestControl_StartSubscribesTopo(t *testing.T) {
	_, ctl, _, _ := startCtlWatcher(t, control.Connecting, nil)
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	assert.Equal(t, []string{"topo::" + topoFormat}, ctl.subs)
}

// topoFormat must mention every variable ListSessionsDetailed reads, or a change to that field is never noticed.
func TestTopoFormatCoversDetailFormat(t *testing.T) {
	re := regexp.MustCompile(`#\{([a-z_]+)\}`)
	have := map[string]bool{}
	for _, m := range re.FindAllStringSubmatch(topoFormat, -1) {
		have[m[1]] = true
	}
	want := re.FindAllStringSubmatch(tmux.DetailFormat, -1)
	require.NotEmpty(t, want)
	for _, m := range want {
		assert.True(t, have[m[1]], "topoFormat lacks #{%s}", m[1])
	}
}

// Real tmux: the control connection alone (wait-for cut, ticker parked) pushes a sessions frame for each change.
func TestControl_RealTmuxChangesBroadcast(t *testing.T) {
	bin, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux not installed")
	}
	dir, err := os.MkdirTemp("/tmp", "d2b")
	require.NoError(t, err)
	t.Setenv("TMUX_TMPDIR", dir)
	t.Setenv("TMUX", "")
	t.Cleanup(func() { _ = exec.Command(bin, "kill-server").Run(); os.RemoveAll(dir) })
	require.NoError(t, exec.Command(bin, "new-session", "-d", "-s", "base", "-c", dir, "--", "sh", "-c", "exec sleep 300").Run())

	conn := control.New(control.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	conn.Start(ctx)

	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { meta.Close() })
	mod := NewSessionModule(meta)
	mod.waitForFn = blockUntilDone
	mod.pollFast, mod.pollSlow = time.Hour, time.Hour
	c := core.New(core.CoreDeps{Tmux: tmux.NewRealExecutor(tmux.WithControl(conn)), Registry: core.NewServiceRegistry()})
	require.NoError(t, mod.Init(c))
	sub := c.Events.AddTestSubscriber()
	t.Cleanup(func() { c.Events.RemoveTestSubscriber(sub) })
	require.NoError(t, mod.Start(ctx))
	t.Cleanup(func() { _ = mod.Stop(context.Background()) })
	require.Eventually(t, func() bool { return conn.State() == control.Ready }, 5*time.Second, 50*time.Millisecond)
	time.Sleep(700 * time.Millisecond)
	drainSessionFrames(t, sub)

	// The user's tmux.conf (base-index and the like) applies here too: address the pane by id, never by index.
	var stderr bytes.Buffer
	q := exec.Command(bin, "list-panes", "-s", "-t", "base", "-F", "#{pane_id}")
	q.Stderr = &stderr
	out, err := q.Output()
	pane := strings.TrimSpace(string(out))
	if err != nil || pane == "" {
		dump, _ := exec.Command(bin, "list-panes", "-a").CombinedOutput()
		sess, _ := exec.Command(bin, "list-sessions").CombinedOutput()
		t.Fatalf("no pane id for base: err=%v stderr=%q sessions=%q panes=%q", err, stderr.String(), sess, dump)
	}
	for _, args := range [][]string{
		{"split-window", "-d", "-t", pane},
		{"rename-window", "-t", pane, "renamed"},
		// sleep -> cat: the foreground command changes without a shell involved.
		{"respawn-pane", "-k", "-t", pane, "--", "sh", "-c", "exec cat"},
	} {
		expireDebounce(mod)
		require.NoError(t, exec.Command(bin, args...).Run(), args)
		require.Eventually(t, func() bool {
			select {
			case <-sub.SendCh():
				return true
			default:
				return false
			}
		}, 2*time.Second, 20*time.Millisecond, "no sessions frame after %v", args)
		time.Sleep(600 * time.Millisecond)
		drainSessionFrames(t, sub)
	}
}

func TestTopoAndDetailFormatsCarryOwnerFlag(t *testing.T) {
	assert.Contains(t, topoFormat, control.OwnerFlagFormat, "a change of @pdx-owner must push a subscription notification")
	assert.Contains(t, tmux.DetailFormat, control.OwnerFlagFormat)
}

// Real tmux: clearing and restoring the owner marker on the dedicated session alone (no other change) pushes a sessions frame
// each time, and the list says control only while it is set.
func TestControl_RealTmuxOwnerFlagChangesBroadcast(t *testing.T) {
	bin, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux not installed")
	}
	dir, err := os.MkdirTemp("/tmp", "x2a")
	require.NoError(t, err)
	t.Setenv("TMUX_TMPDIR", dir)
	t.Setenv("TMUX", "")
	t.Cleanup(func() { _ = exec.Command(bin, "kill-server").Run(); os.RemoveAll(dir) })
	require.NoError(t, exec.Command(bin, "new-session", "-d", "-s", "base", "-c", dir, "--", "sh", "-c", "exec sleep 300").Run())

	conn := control.New(control.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	conn.Start(ctx)

	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { meta.Close() })
	mod := NewSessionModule(meta)
	mod.waitForFn = blockUntilDone
	mod.pollFast, mod.pollSlow = time.Hour, time.Hour
	c := core.New(core.CoreDeps{Tmux: tmux.NewRealExecutor(tmux.WithControl(conn)), Registry: core.NewServiceRegistry()})
	require.NoError(t, mod.Init(c))
	sub := c.Events.AddTestSubscriber()
	t.Cleanup(func() { c.Events.RemoveTestSubscriber(sub) })
	require.NoError(t, mod.Start(ctx))
	t.Cleanup(func() { _ = mod.Stop(context.Background()) })
	require.Eventually(t, func() bool { return conn.State() == control.Ready }, 5*time.Second, 50*time.Millisecond)
	time.Sleep(700 * time.Millisecond)
	drainSessionFrames(t, sub)

	target := "=" + control.DedicatedSession() + ":"
	for _, args := range [][]string{
		{"set-option", "-u", "-t", target, "@pdx-owner"},
		{"set-option", "-t", target, "@pdx-owner", "purdex"},
	} {
		expireDebounce(mod)
		require.NoError(t, exec.Command(bin, args...).Run(), args)
		require.Eventually(t, func() bool {
			select {
			case <-sub.SendCh():
				return true
			default:
				return false
			}
		}, 2*time.Second, 20*time.Millisecond, "no sessions frame after %v", args)
		time.Sleep(600 * time.Millisecond)
		drainSessionFrames(t, sub)
	}
}
