package agent

// Hook order races of #4381. A1-A4 run the same hooks twice: "in order" (control)
// and "overtaken" (the older hook is held and finishes last).

import (
	"bytes"
	"net/http/httptest"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
)

type hookGate struct {
	entered, release chan struct{}
	held             atomic.Bool
}

func newHookGate() *hookGate {
	return &hookGate{entered: make(chan struct{}), release: make(chan struct{})}
}

// hold blocks its first caller until release is closed.
func (g *hookGate) hold() {
	if g.held.CompareAndSwap(false, true) {
		close(g.entered)
		<-g.release
	}
}

// gateVerification holds the hook whose name or payload contains match in verification. It chains, so two can be held.
func gateVerification(t *testing.T, match string) *hookGate {
	t.Helper()
	g, orig := newHookGate(), verifyEventFn
	verifyEventFn = func(m *Module, req EventRequest) verifyDecision {
		if req.PurdexName == match || strings.Contains(string(req.RawEvent), match) {
			g.hold()
		}
		return orig(m, req)
	}
	t.Cleanup(func() { verifyEventFn = orig })
	return g
}

// gateProcessRead holds the next hook at its first process read: after its frame lookup, before its write.
func gateProcessRead(t *testing.T) (*hookGate, *string) {
	t.Helper()
	g, orig, stack := newHookGate(), readProcessInfoFn, new(string)
	var once sync.Once
	readProcessInfoFn = func(pid int) (agentpkg.ProcessInfo, error) {
		once.Do(func() { *stack = string(debug.Stack()) })
		g.hold()
		return orig(pid)
	}
	t.Cleanup(func() { readProcessInfoFn = orig })
	return g, stack
}

func await(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(30 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func startHook(f func()) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	return done
}

// heldPast runs older until g holds it, runs newer to completion, then lets older finish.
func heldPast(t *testing.T, g *hookGate, older, newer func()) {
	t.Helper()
	old := startHook(older)
	await(t, g.entered, "the older hook to be held")
	await(t, startHook(newer), "the newer hook")
	close(g.release)
	await(t, old, "the older hook to finish")
}

func bothOrders(t *testing.T, run func(t *testing.T, overtaken bool)) {
	t.Run("in order", func(t *testing.T) { run(t, false) })
	t.Run("overtaken", func(t *testing.T) { run(t, true) })
}

func postOK(t *testing.T, m *Module, body string) {
	if w := postEvent(m, body); w.Code != 200 {
		t.Errorf("status = %d (body %s)", w.Code, w.Body.String())
	}
}

// ---- A1-A3: a root cc session (newTurnEndModule, pid 100) -------------------

func rootHook(t *testing.T, m *Module, name, sid, extra string) {
	rec := postHookEvent(t, m, name, 100, "t100",
		`{"hook_event_name":"`+strings.TrimPrefix(name, "Pdx")+`","session_id":"`+sid+`","cwd":"/w"`+extra+`}`)
	if rec.Code != 200 {
		t.Errorf("%s: status = %d (body %s)", name, rec.Code, rec.Body.String())
	}
}

func runningRootModule(t *testing.T) *Module {
	t.Helper()
	m := newTurnEndModule(t)
	startSession(t, m, "S1")
	rootHook(t, m, "PdxUserPromptSubmit", "S1", "")
	return m
}

func wantOneRunningFrame(t *testing.T, m *Module) {
	t.Helper()
	frames, err := m.frames.ListAll()
	if err != nil || len(frames) != 1 {
		t.Fatalf("frames = %+v (%v), want exactly one", frames, err)
	}
	if frames[0].Status != agentpkg.StatusRunning {
		t.Fatalf("frame status = %q, want running", frames[0].Status)
	}
}

// #4381 A1: a late SessionStart must not turn the newer prompt's running into idle.
func TestHookOrder_A1_LateSessionStart(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := runningRootModule(t)
		older := func() { rootHook(t, m, "PdxSessionStart", "S2", `,"source":"clear"`) }
		newer := func() { rootHook(t, m, "PdxUserPromptSubmit", "S2", "") }
		if overtaken {
			heldPast(t, gateVerification(t, "PdxSessionStart"), older, newer)
		} else {
			older()
			newer()
		}
		wantOneRunningFrame(t, m)
	})
}

// #4381 A2: a late Esc must not turn the newer prompt's running into idle.
func TestHookOrder_A2_LateInterrupt(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := runningRootModule(t)
		older := func() { rootHook(t, m, "PdxPostToolUseFailure", "S1", `,"is_interrupt":true`) }
		newer := func() { rootHook(t, m, "PdxUserPromptSubmit", "S1", "") }
		if overtaken {
			heldPast(t, gateVerification(t, "PdxPostToolUseFailure"), older, newer)
		} else {
			older()
			newer()
		}
		wantOneRunningFrame(t, m)
	})
}

// #4381 A3: a late SessionEnd must not delete the frame a resume of the same session id took over.
func TestHookOrder_A3_LateSessionEndAfterResume(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := runningRootModule(t)
		older := func() { rootHook(t, m, "PdxSessionEnd", "S1", `,"reason":"other"`) }
		newer := func() {
			rootHook(t, m, "PdxSessionStart", "S1", `,"source":"resume"`)
			rootHook(t, m, "PdxUserPromptSubmit", "S1", "")
		}
		if overtaken {
			heldPast(t, gateVerification(t, "PdxSessionEnd"), older, newer)
		} else {
			older()
			newer()
		}
		wantOneRunningFrame(t, m)
	})
}

// #4381 A4: of two hooks creating the same frame, the older one must not overwrite the newer status.
func TestHookOrder_A4_TwoHooksCreatingOneFrame(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := newLateHookModule(t)
		if ok, err := m.frames.DeleteIfUnchanged(loadFrame(t, m, "%5", 100, "t100").FrameID, 10); err != nil || !ok {
			t.Fatalf("drop the seeded frame: %v %v", ok, err)
		}
		older := func() { postLateHook(t, m, "PdxPostToolUse") }
		newer := func() { postLateHook(t, m, "PdxStop") }
		if overtaken {
			g, stack := gateProcessRead(t)
			old := startHook(older)
			await(t, g.entered, "the older hook to be held")
			// Held in senderProcessInfo, which applyFrameEvent calls after GetByIdentity found nothing.
			if !strings.Contains(*stack, "senderProcessInfo") {
				t.Fatalf("held somewhere else:\n%s", *stack)
			}
			await(t, startHook(newer), "the newer hook")
			if got := loadFrame(t, m, "%5", 100, "t100").Status; got != agentpkg.StatusIdle {
				t.Fatalf("precondition: status = %q, want the Stop's idle", got)
			}
			close(g.release)
			await(t, old, "the older hook to finish")
		} else {
			older()
			newer()
		}
		if got := loadFrame(t, m, "%5", 100, "t100").Status; got != agentpkg.StatusIdle {
			t.Fatalf("frame status = %q, want idle", got)
		}
	})
}

// A SessionStart overtaken by its own session's first prompt loses only its
// status: the start notice, the /clear predecessor, the launch claim and the
// rebuild record still happen.
func TestHookOrder_StaleSessionStartKeepsItsSideEffects(t *testing.T) {
	m := newTurnEndModule(t)
	sub := wireBroadcastSubscriber(t, m)
	m.sessions = fakeProviderWithInstance("inst-1")
	got := make(chan SessionStartEvent, 4)
	t.Cleanup(m.SubscribeSessionStart(func(ev SessionStartEvent) { got <- ev }))
	startSession(t, m, "S1")
	nextStart(t, got)
	releaser := withReleaser(m)
	drainBroadcasts(sub, 100*time.Millisecond)

	heldPast(t, gateVerification(t, "PdxSessionStart"),
		func() { rootHook(t, m, "PdxSessionStart", "S2", `,"source":"clear"`) },
		func() { rootHook(t, m, "PdxUserPromptSubmit", "S2", "") })

	if ev := nextStart(t, got); ev.SessionID != "S2" || ev.PrevSessionID != "S1" {
		t.Errorf("start event = %+v", ev)
	}
	wantPred(t, m, "S2", "S1")
	await(t, releaser.done, "the launch claim release")
	wantOneRunningFrame(t, m)
	found := false
	for _, n := range drainBroadcasts(sub, 200*time.Millisecond) {
		if n.RawEventName != "PdxSessionStart" {
			continue
		}
		found = true
		if n.Status != string(agentpkg.StatusRunning) || n.Detail["pdx_provenance"] == nil {
			t.Errorf("SessionStart broadcast = %+v, want running with pdx_provenance", n)
		}
	}
	if !found {
		t.Error("the SessionStart was not broadcast")
	}
}

// Without a rebuild record there is nothing the refused SessionStart still has to say.
func TestHookOrder_StaleSessionStartWithoutProvenanceEndsEarly(t *testing.T) {
	m := newTurnEndModule(t)
	sub := wireBroadcastSubscriber(t, m)
	got := make(chan SessionStartEvent, 4)
	startSession(t, m, "S1")
	t.Cleanup(m.SubscribeSessionStart(func(ev SessionStartEvent) { got <- ev }))
	drainBroadcasts(sub, 100*time.Millisecond)

	uncertain := func() {
		body := []byte(`{"tmux_session":"work","tmux_pane_id":"%5","sender_pid":100,"sender_start_time":"t100","sender_uncertain":true,` +
			`"purdex_name":"PdxSessionStart","agent_type":"cc","raw_event":{"session_id":"S2","cwd":"/w","source":"clear"}}`)
		w := httptest.NewRecorder()
		m.handleEvent(w, httptest.NewRequest("POST", "/api/agent/event", bytes.NewReader(body)))
		if w.Code != 200 {
			t.Errorf("status = %d (body %s)", w.Code, w.Body.String())
		}
	}
	heldPast(t, gateVerification(t, "PdxSessionStart"), uncertain,
		func() { rootHook(t, m, "PdxUserPromptSubmit", "S2", "") })

	wantOneRunningFrame(t, m)
	for _, n := range drainBroadcasts(sub, 200*time.Millisecond) {
		if n.RawEventName == "PdxSessionStart" {
			t.Errorf("broadcast = %+v, want none named PdxSessionStart", n)
		}
	}
	select {
	case ev := <-got:
		t.Errorf("start event = %+v, want none", ev)
	default:
	}
}

// Two hooks that both found no frame. No shipped provider reaches the insert
// without a status, so the method is called directly.
func TestHookOrder_InsertFrameOrder(t *testing.T) {
	m := newTurnEndModule(t)
	insert := func(pid int, seq int64, status agentpkg.Status) (store.Frame, bool) {
		req := EventRequest{TmuxPaneID: "%5", AgentType: "cc", SenderPID: pid, SenderStartTime: "t", identitySeq: seq}
		f, stale, err := m.insertFrame(req, agentpkg.LifecycleNone, 1, "", status, 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		return f, stale
	}
	insert(100, 10, "")
	if f, stale := insert(100, 5, agentpkg.StatusRunning); stale || f.Status != agentpkg.StatusRunning {
		t.Errorf("after a later status-less hook: status = %q stale = %v, want running, false", f.Status, stale)
	}
	insert(101, 10, agentpkg.StatusRunning)
	if f, stale := insert(101, 5, agentpkg.StatusIdle); !stale || f.Status != agentpkg.StatusRunning {
		t.Errorf("after a later running: status = %q stale = %v, want running, true", f.Status, stale)
	}
}

// The arrival counter restarts above what the database holds, so the first
// SessionStart and SessionEnd of a new daemon are not taken for old ones.
func TestHookOrder_AfterRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.db")
	boot := func() (*Module, *store.AgentEventStore) {
		m := newTurnEndModule(t)
		events, err := store.OpenAgentEvent(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { events.Close() })
		frames, err := events.Frames()
		if err != nil {
			t.Fatal(err)
		}
		m.events, m.frames = events, frames
		return m, events
	}
	m, events := boot()
	startSession(t, m, "S1")
	rootHook(t, m, "PdxUserPromptSubmit", "S1", "")
	if err := events.Close(); err != nil {
		t.Fatal(err)
	}

	m, _ = boot()
	rootHook(t, m, "PdxSessionStart", "S1", `,"source":"resume"`)
	if got := loadFrame(t, m, "%5", 100, "t100").Status; got != agentpkg.StatusIdle {
		t.Fatalf("status after the SessionStart = %q, want idle", got)
	}
	rootHook(t, m, "PdxSessionEnd", "S1", `,"reason":"other"`)
	if frames, err := m.frames.ListAll(); err != nil || len(frames) != 0 {
		t.Fatalf("frames = %+v (%v), want none after the SessionEnd", frames, err)
	}
}

// Esc writes the status only: a subagent attached between its read and its write stays.
func TestHookOrder_InterruptKeepsConcurrentSubagent(t *testing.T) {
	m := delegationModuleWithRealCCProvider(t)
	seedCCFrameWithSubagentReal(t, m, "agent-X")
	sendBody(t, m, promptBody())

	var once sync.Once
	orig := interruptBeforeWriteFn
	interruptBeforeWriteFn = func(m *Module) {
		once.Do(func() { sendBody(t, m, ccBody("PdxSubagentStart", map[string]any{"agent_id": "agent-Y"})) })
	}
	t.Cleanup(func() { interruptBeforeWriteFn = orig })

	sendBody(t, m, interruptBody(""))

	row := findCCFrameRow(t, m)
	if row.Status != agentpkg.StatusIdle || len(row.Subagents) != 2 {
		t.Fatalf("status = %q subagents = %+v, want idle with agent-X and agent-Y", row.Status, row.Subagents)
	}
}

// observingSessions runs onList on every session listing.
type observingSessions struct {
	*fakeSessionProvider
	onList func()
}

func (s *observingSessions) ListSessions() ([]session.SessionInfo, error) {
	if s.onList != nil {
		s.onList()
	}
	return s.fakeSessionProvider.ListSessions()
}

// The emit slot syncs currentStatus from the frames anyway, so it is read before
// that: the emit's session-code lookup runs between the handler's write and the slot.
func TestHookOrder_SessionStartCurrentStatusBeforeEmit(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := runningRootModule(t)
		wireBroadcastSubscriber(t, m)
		sessions := &observingSessions{fakeSessionProvider: m.sessions.(*fakeSessionProvider)}
		m.sessions = sessions
		var seen []string
		observe := func() {
			sessions.onList = func() {
				st, _ := m.AgentStatus("work")
				seen = append(seen, st)
			}
		}
		start := func() { rootHook(t, m, "PdxSessionStart", "S2", `,"source":"clear"`) }

		want := string(agentpkg.StatusIdle) // on time: its own status is written
		if overtaken {
			want = string(agentpkg.StatusRunning) // stale: the later prompt's stays, as in the frame
			heldPast(t, gateVerification(t, "PdxSessionStart"), start, func() {
				rootHook(t, m, "PdxUserPromptSubmit", "S2", "")
				observe()
			})
			wantOneRunningFrame(t, m)
		} else {
			observe()
			start()
		}
		if len(seen) == 0 || seen[len(seen)-1] != want {
			t.Errorf("currentStatus before the emit = %v, want it to end with %q", seen, want)
		}
	})
}

// Esc writes no parent link: one read before the parent frame was deleted would break the foreign key.
func TestHookOrder_InterruptAfterItsParentFrameIsGone(t *testing.T) {
	m := delegationModuleWithRealCCProvider(t)
	seedCCFrameWithSubagentReal(t, m, "agent-X")
	sendBody(t, m, promptBody())
	parent, err := m.frames.Upsert(store.Frame{PaneID: "%6", AgentType: "cc", PID: 300, ProcessStartTime: "t300",
		Status: agentpkg.StatusRunning, StartedAt: 1, LastSeenAt: 1, Verified: true})
	if err != nil {
		t.Fatal(err)
	}
	child := findCCFrameRow(t, m)
	child.ParentFrameID, child.Status = parent.FrameID, ""
	if err := m.frames.UpdateHookPath(child); err != nil {
		t.Fatal(err)
	}

	orig := interruptBeforeWriteFn
	interruptBeforeWriteFn = func(m *Module) {
		if err := m.frames.Delete(parent.FrameID); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(func() { interruptBeforeWriteFn = orig })

	sendBody(t, m, interruptBody(""))

	if row := findCCFrameRow(t, m); row.Status != agentpkg.StatusIdle || row.ParentFrameID != "" {
		t.Fatalf("status = %q parent = %q, want idle without a parent", row.Status, row.ParentFrameID)
	}
}
