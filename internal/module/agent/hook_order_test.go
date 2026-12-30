package agent

// Reproductions of the hook order races of #4381. Each one runs the same hooks
// twice: "in order" (control, must pass) and "overtaken" (the older hook is held
// and finishes last).

import (
	"encoding/json"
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
	case <-time.After(5 * time.Second):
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

type observingSessions struct {
	*fakeSessionProvider
	onList func()
}

func (s *observingSessions) ListSessions() ([]session.SessionInfo, error) {
	out, err := s.fakeSessionProvider.ListSessions()
	if s.onList != nil {
		s.onList()
	}
	return out, err
}

// #4381 A5: between a hook's write and its emit, currentStatus must not go back to the overtaken status.
func TestHookOrder_A5_StaleCurrentStatusBeforeEmit(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := newLateHookModule(t)
		wireBroadcastSubscriber(t, m)
		sessions := &observingSessions{fakeSessionProvider: m.sessions.(*fakeSessionProvider)}
		m.sessions = sessions

		// The emit's session-code lookup runs after the handler wrote currentStatus and before the emit slot syncs it.
		var seen []agentpkg.Status
		observe := func() {
			sessions.onList = func() {
				st, _ := m.AgentStatus("work")
				seen = append(seen, agentpkg.Status(st))
			}
		}
		older := func() { postLateHook(t, m, "PdxPostToolUse") }
		newer := func() { postLateHook(t, m, "PdxStop") }
		if overtaken {
			g, orig := newHookGate(), afterHookPathFn
			afterHookPathFn = func(*Module, string) { g.hold() }
			t.Cleanup(func() { afterHookPathFn = orig })
			old := startHook(older)
			await(t, g.entered, "the older hook to be held")
			await(t, startHook(newer), "the newer hook")
			observe()
			close(g.release)
			await(t, old, "the older hook to finish")
		} else {
			older()
			observe()
			newer()
		}

		final, _ := m.AgentStatus("work")
		t.Logf("read between write and emit = %v, final currentStatus = %q, frame = %q",
			seen, final, loadFrame(t, m, "%5", 100, "t100").Status)
		if final != string(agentpkg.StatusIdle) {
			t.Errorf("final currentStatus = %q, want idle", final)
		}
		if len(seen) == 0 {
			t.Fatal("the lookup between write and emit never ran")
		}
		for _, st := range seen {
			if st != agentpkg.StatusIdle {
				t.Errorf("currentStatus between write and emit = %q, want idle", st)
			}
		}
	})
}

// ---- B1, B6: a cc pane with a subagent (idleMainWithSubagent, pid 200) ------

func markedPermission(mark string) string {
	return ccBody("PdxPermissionRequest", map[string]any{"tool_name": mark})
}

// #4381 B1: a subagent's PostToolUse past its check must not clear the main conversation's newer-written waiting.
func TestHookOrder_B1_SubagentToolClearsMainWait(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := idleMainWithSubagent(t)
		postOK(t, m, permissionBy("agent-X"))
		main := func() { postOK(t, m, markedPermission("late-main")) }
		tool := func() { postOK(t, m, subagentTool("agent-X")) }
		if overtaken {
			verify := gateVerification(t, "late-main")
			mainDone := startHook(main) // arrives first: the smaller sequence number
			await(t, verify.entered, "the main ask to be held")
			read, _ := gateProcessRead(t)
			toolDone := startHook(tool) // past takeSubagentWait, not yet written
			await(t, read.entered, "the tool hook to be held")
			close(verify.release)
			await(t, mainDone, "the main ask")
			if got := findCCFrameRow(t, m).Status; got != agentpkg.StatusWaiting {
				t.Fatalf("precondition: status = %q, want waiting", got)
			}
			close(read.release)
			await(t, toolDone, "the tool hook")
		} else {
			main()
			tool()
		}
		if got := findCCFrameRow(t, m).Status; got != agentpkg.StatusWaiting {
			t.Fatalf("frame status = %q, want waiting (the main ask is unanswered)", got)
		}
	})
}

// #4381 B6: late main-conversation hooks must not drop the record of a later subagent ask.
func TestHookOrder_B6_LateMainHooksDropSubagentRecord(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := idleMainWithSubagent(t)
		stop := func() { postOK(t, m, ccBody("PdxStop", map[string]any{"last_assistant_message": "done"})) }
		main := func() { postOK(t, m, markedPermission("late-main")) }
		ask := func() { postOK(t, m, permissionBy("agent-X")) }
		if overtaken {
			gStop := gateVerification(t, "PdxStop")
			stopDone := startHook(stop)
			await(t, gStop.entered, "the Stop to be held")
			gMain := gateVerification(t, "late-main")
			mainDone := startHook(main)
			await(t, gMain.entered, "the main ask to be held")
			await(t, startHook(ask), "the subagent ask")
			close(gMain.release)
			await(t, mainDone, "the main ask")
			close(gStop.release)
			await(t, stopDone, "the Stop")
		} else {
			stop()
			main()
			ask()
		}
		req := EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{"agent_id":"agent-X"}`)}
		_, recorded := m.takeSubagentWait(req, false)
		before := findCCFrameRow(t, m).Status
		postOK(t, m, subagentTool("agent-X"))
		after := findCCFrameRow(t, m).Status
		t.Logf("record = %v, status before X's tool = %q, after = %q", recorded, before, after)
		if !recorded {
			t.Fatalf("agent-X's record is gone; status stays %q after its approved tool", after)
		}
	})
}

// #4381 B4: outside tmux, a late subagent ask must not let that subagent clear the main conversation's waiting.
func TestHookOrder_B4_NonTmuxLateSubagentAsk(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := delegationModuleWithRealCCProvider(t)
		sub := m.core.Events.AddTestSubscriber()
		t.Cleanup(func() { m.core.Events.RemoveTestSubscriber(sub) })
		hook := func(name, extra string) {
			postOK(t, m, `{"tmux_session":"","tmux_pane_id":"","sender_pid":200,"sender_start_time":"t200","agent_type":"cc","purdex_name":"`+
				name+`","raw_event":{"session_id":"abc-123"`+extra+`}}`)
		}
		ask := func() { hook("PdxPermissionRequest", `,"agent_id":"agent-X","tool_name":"late-x"`) }
		main := func() { hook("PdxPermissionRequest", `,"tool_name":"Write"`) }
		if overtaken {
			heldPast(t, gateVerification(t, "late-x"), ask, main)
		} else {
			ask()
			main()
		}
		hook("PdxPostToolUse", `,"agent_id":"agent-X","tool_name":"Write"`)

		var sent []string
		for _, n := range drainBroadcasts(sub, 100*time.Millisecond) {
			sent = append(sent, n.Status)
		}
		if len(sent) == 0 || sent[len(sent)-1] != string(agentpkg.StatusWaiting) {
			t.Fatalf("statuses sent = %v, want the last to stay waiting (the main ask is unanswered)", sent)
		}
	})
}

// renamingSessions moves the name "work" to another session right after one listing, when armed.
type renamingSessions struct {
	*fakeSessionProvider
	armed  bool
	rename func()
}

func (s *renamingSessions) ListSessions() ([]session.SessionInfo, error) {
	out, err := s.fakeSessionProvider.ListSessions()
	if s.armed {
		s.armed = false
		s.rename()
	}
	return out, err
}

// #4381 B5: the re-sent light is matched by name and then read by name; a rename in between sends another session's light.
func TestHookOrder_B5_ResendAfterRename(t *testing.T) {
	code9, err := session.EncodeSessionID("$9")
	if err != nil {
		t.Fatal(err)
	}
	code10, err := session.EncodeSessionID("$10")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name              string
		overtaken, rename bool
	}{
		{"in order", false, false},
		{"overtaken, no rename", true, false},
		{"overtaken, renamed", true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			m := newLateHookModule(t)
			sub := wireBroadcastSubscriber(t, m)
			fakeTmux := m.core.Tmux.(interface{ SetPaneSessionName(string, string) })
			fakeTmux.SetPaneSessionName("%6", "other")
			if _, err := m.frames.Upsert(store.Frame{PaneID: "%6", AgentType: "cc", PID: 600, PPID: 1, ProcessStartTime: "t600",
				Status: agentpkg.StatusWaiting, StartedAt: 20, LastSeenAt: 20, Verified: true}); err != nil {
				t.Fatal(err)
			}
			inner := &fakeSessionProvider{sessions: []session.SessionInfo{{Code: code9, Name: "work"}, {Code: code10, Name: "other"}}}
			sessions := &renamingSessions{fakeSessionProvider: inner, rename: func() {
				fakeTmux.SetPaneSessionName("%5", "renamed")
				fakeTmux.SetPaneSessionName("%6", "work")
				inner.sessions = []session.SessionInfo{{Code: code9, Name: "renamed"}, {Code: code10, Name: "work"}}
			}}
			m.sessions = sessions
			hook := func(name string) {
				postOK(t, m, `{"tmux_session":"work","tmux_session_id":"$9","tmux_pane_id":"%5","sender_pid":100,"sender_start_time":"t100","agent_type":"cc","purdex_name":"`+
					name+`","raw_event":{"session_id":"s1","cwd":"/w"}}`)
			}
			older := func() { hook("PdxPostToolUse") }
			newer := func() { hook("PdxStop") }
			if c.overtaken {
				g := gateVerification(t, "PdxPostToolUse")
				old := startHook(older)
				await(t, g.entered, "the older hook to be held")
				await(t, startHook(newer), "the newer hook")
				sessions.armed = c.rename // the next listing is finishStaleHook's name comparison
				close(g.release)
				await(t, old, "the older hook to finish")
			} else {
				older()
				newer()
			}
			if c.rename && sessions.armed {
				t.Fatal("the rename never happened")
			}

			for len(sub.SendCh()) > 0 {
				var env struct{ Session, Value string }
				var n agentpkg.NormalizedEvent
				if err := json.Unmarshal(<-sub.SendCh(), &env); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal([]byte(env.Value), &n); err != nil {
					t.Fatal(err)
				}
				// Session $9 only ever ran and then stopped; "waiting" is pane %6 of $10.
				if env.Session == code9 && n.Status == string(agentpkg.StatusWaiting) {
					t.Errorf("sent under $9's code: %s %q, which is session $10's light", n.RawEventName, n.Status)
				}
			}
		})
	}
}
