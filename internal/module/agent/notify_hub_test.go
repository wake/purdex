package agent

import (
	"errors"
	"log"
	"net/http"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
)

// PU-3a: every live tmux `hook` frame goes to in-process subscribers from the single place frames are
// broadcast, without ever making the emitter wait.

func notifyModule(t *testing.T) (*Module, chan NotifyEvent) {
	t.Helper()
	m := newTurnEndModule(t)
	m.core = &core.Core{Events: core.NewEventsBroadcaster(), Tmux: tmux.NewFakeExecutor()}
	got := make(chan NotifyEvent, 16)
	t.Cleanup(m.SubscribeNotify(func(ev NotifyEvent) { got <- ev }))
	return m, got
}

func wantNotify(t *testing.T, got chan NotifyEvent) NotifyEvent {
	t.Helper()
	select {
	case ev := <-got:
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("no NotifyEvent")
	}
	return NotifyEvent{}
}

func wantNoNotify(t *testing.T, got chan NotifyEvent) {
	t.Helper()
	select {
	case ev := <-got:
		t.Fatalf("published: %+v", ev)
	case <-time.After(200 * time.Millisecond):
	}
}

func frameOf(status string) func(*SessionProjection, error) (agentpkg.NormalizedEvent, bool) {
	return func(*SessionProjection, error) (agentpkg.NormalizedEvent, bool) {
		return agentpkg.NormalizedEvent{AgentType: "cc", Status: status, BroadcastTs: 7}, true
	}
}

// Each source of a tmux `hook` frame publishes it exactly once, with the code and the session's name. Mutation
// gate: drop the publish call in emitSlot → red for every kind. A hook frame is re-stamped in the slot.
func TestNotify_EverySourcePublishesOnce(t *testing.T) {
	for _, kind := range []slotKind{kindHook, kindWorker, kindSweep, kindProbe} {
		t.Run(string(kind), func(t *testing.T) {
			m, got := notifyModule(t)
			if !m.emitSessionWith(kind, "code-1", "sess-1", frameOf("waiting")) {
				t.Fatal("the frame did not go out")
			}
			ev := wantNotify(t, got)
			if ev.SessionCode != "code-1" || ev.SessionName != "sess-1" || ev.Event.Status != "waiting" {
				t.Fatalf("event = %+v", ev)
			}
			if ts := ev.Event.BroadcastTs; kind == kindHook && ts <= 7 || kind != kindHook && ts != 7 {
				t.Fatalf("BroadcastTs = %d, want > 7 for a hook and 7 for the rest", ts)
			}
			if ev.Event.Seq == 0 {
				t.Fatalf("the event is not the frame as broadcast (seq %d): it was published before the slot stamped it", ev.Event.Seq)
			}
			wantNoNotify(t, got)
		})
	}
}

// The minimal probe frame passes no session name to the slot (nothing to read), but it is a tmux session's frame:
// it publishes under the probe's session name. Mutation gate: pass "" as notifyName → red.
func TestNotify_MinimalProbeFramePublishesUnderTheProbedSession(t *testing.T) {
	m, got := notifyModule(t)
	m.sessions = fakeProviderWithInstance("inst-1")
	if !m.emitSlot(kindProbe, "code-p", "", "probed", "", frameOf("idle")) {
		t.Fatal("the frame did not go out")
	}
	if ev := wantNotify(t, got); ev.SessionName != "probed" || ev.SessionCode != "code-p" {
		t.Fatalf("event = %+v", ev)
	}
}

// A session outside tmux is not part of the feed. Mutation gate: drop the kindNonTmux test → red.
func TestNotify_NonTmuxFrameIsNotPublished(t *testing.T) {
	m, got := notifyModule(t)
	if !m.emitSession(kindNonTmux, "n-code", "", func(*SessionProjection) (agentpkg.NormalizedEvent, bool) {
		return agentpkg.NormalizedEvent{AgentType: "cc", Status: "waiting"}, true
	}) {
		t.Fatal("the frame did not go out")
	}
	wantNoNotify(t, got)
	// The kind alone excludes it, even if a caller handed a name (the empty name is a second line of defence).
	m.emitSlot(kindNonTmux, "n-code", "", "named", "", frameOf("waiting"))
	wantNoNotify(t, got)
}

// A frame that went nowhere (declined by its builder, no code, no bus) is not published either.
func TestNotify_NothingPublishedWhenNothingWasBroadcast(t *testing.T) {
	m, got := notifyModule(t)
	m.emitSessionWith(kindHook, "code-1", "sess-1", func(*SessionProjection, error) (agentpkg.NormalizedEvent, bool) {
		return agentpkg.NormalizedEvent{}, false // declined
	})
	m.emitSessionWith(kindHook, "", "sess-1", frameOf("idle")) // no code: the view syncs, nothing is sent
	wantNoNotify(t, got)
	m.core.Events = nil // no bus
	m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("idle"))
	wantNoNotify(t, got)
}

// A mod / sweep / probe frame describes the projection, so its session id is the projection's frame (top, then
// primary); a hook frame carries the id the hook names, whatever the projection says. Mutation gates: leave the id
// empty, ignore the top frame, or read a hook's id from the projection → red.
func TestNotify_SessionIDSource(t *testing.T) {
	m, got := notifyModule(t)
	proj := &SessionProjection{TopFrame: &store.Frame{SessionID: "top"}, PrimaryFrame: &store.Frame{SessionID: "primary"}}
	m.publishNotify(kindSweep, "c", "s", "", proj, agentpkg.NormalizedEvent{})
	if ev := wantNotify(t, got); ev.SessionID != "top" {
		t.Fatalf("sweep id = %q, want the top frame's", ev.SessionID)
	}
	m.publishNotify(kindProbe, "c", "s", "", &SessionProjection{PrimaryFrame: &store.Frame{SessionID: "primary"}}, agentpkg.NormalizedEvent{})
	if ev := wantNotify(t, got); ev.SessionID != "primary" {
		t.Fatalf("probe id = %q, want the primary frame's", ev.SessionID)
	}
	m.publishNotify(kindWorker, "c", "s", "", nil, agentpkg.NormalizedEvent{})
	if ev := wantNotify(t, got); ev.SessionID != "" {
		t.Fatalf("worker id = %q, want empty without a projection", ev.SessionID)
	}
	m.publishNotify(kindHook, "c", "s", "from-hook", proj, agentpkg.NormalizedEvent{})
	if ev := wantNotify(t, got); ev.SessionID != "from-hook" {
		t.Fatalf("hook id = %q, want the id the hook names, not the projection's", ev.SessionID)
	}
	m.publishNotify(kindHook, "c", "s", "", proj, agentpkg.NormalizedEvent{})
	if ev := wantNotify(t, got); ev.SessionID != "" {
		t.Fatalf("hook id = %q, want empty when the hook names none (never a guess from the projection)", ev.SessionID)
	}
}

// The real hook path: session A owns the pane's projection, a detail-only hook from session B arrives. The event
// is B's. Mutation gate: take the id from the projection in the hook path → red.
func TestNotify_HookFrameCarriesTheSenderSessionNotTheProjectionWinner(t *testing.T) {
	m, got := notifyModule(t)
	startSession(t, m, "A")
	if ev := wantNotify(t, got); ev.SessionID != "A" {
		t.Fatalf("SessionStart event = %+v", ev)
	}
	req := EventRequest{AgentType: "cc", PurdexName: "PdxStop", TmuxSession: "work", RawEvent: []byte(`{"session_id":"B","hook_event_name":"Stop"}`)}
	m.emitHookSession(req, func(*SessionProjection) (agentpkg.NormalizedEvent, bool) {
		return agentpkg.NormalizedEvent{AgentType: "cc", Status: "idle"}, true
	})
	if ev := wantNotify(t, got); ev.SessionID != "B" {
		t.Fatalf("session id = %q, want B (the sender), not A (the pane's winner)", ev.SessionID)
	}
}

// A hook the daemon answers 500 before its frame went out publishes nothing (the sender retries it). Mutation
// gate: publish at the handler's entry → red.
func TestNotify_HookAnswered500PublishesNothing(t *testing.T) {
	m, got := notifyModule(t)
	startSession(t, m, "S500")
	if ev := wantNotify(t, got); ev.SessionID != "S500" || ev.SessionName == "" { // a real hook publishes, with the agent's session id
		t.Fatalf("SessionStart event = %+v", ev)
	}
	old := eventsDeleteFn
	eventsDeleteFn = func(*Module, string) error { return errors.New("disk I/O error") }
	defer func() { eventsDeleteFn = old }()
	if code := postStop(t, m, `{"hook_event_name":"Stop","session_id":"S500","last_assistant_message":"x"}`); code != http.StatusInternalServerError {
		t.Fatalf("answered %d, want 500", code)
	}
	wantNoNotify(t, got)
}

// A subscribe-time replay (the Snapshot frame) does not go through the slot, so it is never published.
func TestNotify_SnapshotReplayIsNotPublished(t *testing.T) {
	m, got := notifyModule(t)
	if m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("idle")) {
		wantNotify(t, got)
	}
	// What a subscriber receives on subscribing: built and sent to that one client, outside emitSlot.
	m.core.Events.Broadcast("code-1", "hook", `{"snapshot":true}`)
	wantNoNotify(t, got)
}

// A subscriber that never reads cannot slow the emitter: the sends are non-blocking, the overflow is counted,
// and another subscriber still gets every frame. Mutation gate: a blocking send → the test times out.
func TestNotify_AStuckSubscriberDoesNotSlowTheEmitter(t *testing.T) {
	m, got := notifyModule(t)
	release := make(chan struct{})
	var entered atomic.Bool
	defer m.SubscribeNotify(func(NotifyEvent) { entered.Store(true); <-release })()
	defer close(release)
	done := make(chan struct{})
	go func() {
		for i := 0; i < notifySubBuffer*3; i++ {
			m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("running"))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the emitter was held up by a stuck subscriber")
	}
	if m.NotifyDropped() == 0 {
		t.Fatal("overflow was not counted")
	}
	// The healthy subscriber is fed by a goroutine of its own, so the emitter being done does not mean its first frame has arrived (#3923: on a busy
	// host that goroutine may not have run yet): wait for the frame (wantNotify fails after 2 s with nothing), then take what else is there.
	wantNotify(t, got)
}

// A subscriber that panics does not end delivery; unsubscribing twice is harmless and later frames do not reach it.
func TestNotify_PanicIsolatedAndUnsubscribeIdempotent(t *testing.T) {
	m, got := notifyModule(t)
	var calls atomic.Int32
	unsub := m.SubscribeNotify(func(NotifyEvent) { calls.Add(1); panic("boom") })
	m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("idle"))
	wantNotify(t, got)
	m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("running"))
	wantNotify(t, got)
	deadline := time.Now().Add(2 * time.Second)
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if calls.Load() != 2 {
		t.Fatalf("a panicking subscriber was called %d times, want 2 (delivery continues)", calls.Load())
	}
	unsub()
	unsub()
	m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("idle"))
	wantNotify(t, got)
}

type gatedWriter struct{ gate chan struct{} }

func (w gatedWriter) Write(p []byte) (int, error) { <-w.gate; return len(p), nil }

// The overflow log is written outside emit.mu and the hub's lock: a log target that blocks does not hold up the
// emitter. Mutation gate: log synchronously in publish → the emitter hangs on the first overflow.
func TestNotify_ABlockedLogTargetDoesNotHoldUpTheEmitter(t *testing.T) {
	m, _ := notifyModule(t)
	gate := make(chan struct{})
	var open sync.Once
	openGate := func() { open.Do(func() { close(gate) }) } // a failing run must not deadlock its own cleanup
	log.SetOutput(gatedWriter{gate})
	defer func() { openGate(); time.Sleep(50 * time.Millisecond); log.SetOutput(os.Stderr) }()
	release := make(chan struct{})
	defer m.SubscribeNotify(func(NotifyEvent) { <-release })()
	defer close(release)
	done := make(chan struct{})
	go func() {
		for i := 0; i < notifySubBuffer*2; i++ {
			m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("running"))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		openGate()
		t.Fatal("the emitter was held up by a blocked log target")
	}
	// Sustained overflow against a log target that stays blocked does not pile goroutines up (one log write waits at a time).
	before := runtime.NumGoroutine()
	for i := 0; i < 2000; i++ {
		m.emitSessionWith(kindHook, "code-1", "sess-1", frameOf("running"))
	}
	if grew := runtime.NumGoroutine() - before; grew > 5 {
		openGate()
		t.Fatalf("%d goroutines accumulated behind a blocked log target", grew)
	}
}

// The push module reads the feed from the service registry, as it reads the team module's approval feed. Mutation
// gate: drop the Register in Init → red.
func TestModuleInit_RegistersTheNotifyFeed(t *testing.T) {
	m := newTestModule(t)
	fake := tmux.NewFakeExecutor()
	m.tmux = fake
	c := core.New(core.CoreDeps{Config: &config.Config{}, Tmux: fake, Registry: core.NewServiceRegistry()})
	c.Registry.Register(session.RegistryKey, &fakeFastSessionProvider{})
	if err := m.Init(c); err != nil {
		t.Fatalf("Init: %v", err)
	}
	svc, ok := c.Registry.Get(NotifyFeedKey)
	if !ok {
		t.Fatal("NotifyFeedKey not registered")
	}
	feed, ok := svc.(NotifyFeed)
	if !ok {
		t.Fatalf("registered service is not a NotifyFeed: %T", svc)
	}
	got := make(chan NotifyEvent, 1)
	defer feed.SubscribeNotify(func(ev NotifyEvent) { got <- ev })()
	m.notifies.publish(NotifyEvent{SessionCode: "c"})
	if ev := wantNotify(t, got); ev.SessionCode != "c" {
		t.Fatalf("event = %+v", ev)
	}
}
