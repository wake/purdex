package agent

// Hook order races on the record of who caused a waiting light. Most run the
// same hooks twice: "in order" (control) and "overtaken" (an older hook is held
// and finishes later).

import (
	"encoding/json"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
)

func markedPermission(mark string) string {
	return ccBody("PdxPermissionRequest", map[string]any{"tool_name": mark})
}

// waitRecorded reports whether agent-X's record is still there for a hook arriving now.
func waitRecorded(m *Module) bool {
	_, _, ok := m.takeSubagentWait(EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{"agent_id":"agent-X"}`),
		identitySeq: m.frames.NextIdentitySeq()}, false)
	return ok
}

func wantStatus(t *testing.T, m *Module, want agentpkg.Status, why string) {
	t.Helper()
	if got := findCCFrameRow(t, m).Status; got != want {
		t.Fatalf("frame status = %q, want %s (%s)", got, want, why)
	}
}

// wantAnswered checks the frame and the last light sent are back to idle, the
// light before the asks.
func wantAnswered(t *testing.T, m *Module, sub *core.EventSubscriber) {
	t.Helper()
	wantStatus(t, m, agentpkg.StatusIdle, "the ask was answered")
	sent := drainBroadcasts(sub, 100*time.Millisecond)
	if len(sent) == 0 || sent[len(sent)-1].Status != string(agentpkg.StatusIdle) {
		t.Fatalf("broadcasts = %+v, want the last one idle", sent)
	}
}

// A subagent's PostToolUse past its check must not clear the main conversation's newer-written waiting.
func TestHookOrder_SubagentToolPastCheckKeepsMainWait(t *testing.T) {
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
			wantStatus(t, m, agentpkg.StatusWaiting, "precondition")
			close(read.release)
			await(t, toolDone, "the tool hook")
		} else {
			main()
			tool()
		}
		wantStatus(t, m, agentpkg.StatusWaiting, "the main ask is unanswered")
	})
}

// The release is written under the ask's number, so a main ask that arrived
// between the ask and the tool, and finishes after it, still lands.
func TestHookOrder_MainAskBetweenSubagentAskAndToolStillLands(t *testing.T) {
	m := idleMainWithSubagent(t)
	postOK(t, m, permissionBy("agent-X"))
	heldPast(t, gateVerification(t, "late-main"),
		func() { postOK(t, m, markedPermission("late-main")) },
		func() {
			postOK(t, m, subagentTool("agent-X"))
			wantStatus(t, m, agentpkg.StatusIdle, "precondition: released")
		})
	wantStatus(t, m, agentpkg.StatusWaiting, "the main ask is unanswered")
}

// An earlier tool call cannot answer a later ask of the same subagent.
func TestHookOrder_EarlierToolKeepsLaterAsk(t *testing.T) {
	m := idleMainWithSubagent(t)
	postOK(t, m, permissionBy("agent-X"))
	heldPast(t, gateVerification(t, "PdxPostToolUse"),
		func() { postOK(t, m, subagentTool("agent-X")) },
		func() { postOK(t, m, permissionBy("agent-X")) })
	wantStatus(t, m, agentpkg.StatusWaiting, "the second ask is unanswered")
	if !waitRecorded(m) {
		t.Fatal("the second ask's record is gone")
	}
}

// Late main-conversation hooks must not drop the record of a later subagent ask.
func TestHookOrder_LateMainHooksKeepSubagentRecord(t *testing.T) {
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
		if !waitRecorded(m) {
			t.Fatalf("agent-X's record is gone; status = %q", findCCFrameRow(t, m).Status)
		}
		postOK(t, m, subagentTool("agent-X"))
		if got := findCCFrameRow(t, m).Status; got == agentpkg.StatusWaiting {
			t.Fatal("still waiting after X's approved tool")
		}
	})
}

// A subagent ask that arrived before the main conversation's, processed after it,
// must not let that subagent clear the main waiting.
func TestHookOrder_LateSubagentAskKeepsMainWait(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := idleMainWithSubagent(t)
		ask := func() {
			postOK(t, m, ccBody("PdxPermissionRequest", map[string]any{"tool_name": "late-x", "agent_id": "agent-X"}))
		}
		main := func() { postOK(t, m, permissionBy("")) }
		if overtaken {
			heldPast(t, gateVerification(t, "late-x"), ask, main)
		} else {
			ask()
			main()
		}
		postOK(t, m, subagentTool("agent-X"))
		wantStatus(t, m, agentpkg.StatusWaiting, "the main ask is unanswered")
	})
}

// The same outside tmux, where there is no frame and only the record decides.
func TestHookOrder_NonTmuxLateSubagentAskKeepsMainWait(t *testing.T) {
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

// A subagent ask on top of the main conversation's waiting has no light to go
// back to but running.
func TestHookOrder_SubagentAskOverMainWaitReleasesToRunning(t *testing.T) {
	m := idleMainWithSubagent(t)
	postOK(t, m, permissionBy(""))
	postOK(t, m, permissionBy("agent-X"))
	postOK(t, m, subagentTool("agent-X"))
	wantStatus(t, m, agentpkg.StatusRunning, "no light recorded under the main wait")
}

// The tool call that answers the first ask may arrive while a second ask is
// recorded but not yet written; that second write must not bring waiting back.
func TestHookOrder_AnsweredAskDoesNotReturnToWaiting(t *testing.T) {
	bothOrders(t, func(t *testing.T, overtaken bool) {
		m := idleMainWithSubagent(t)
		sub := m.core.Events.AddTestSubscriber()
		t.Cleanup(func() { m.core.Events.RemoveTestSubscriber(sub) })
		postOK(t, m, permissionBy("agent-X"))
		ask := func() { postOK(t, m, permissionBy("agent-X")) }
		tool := func() { postOK(t, m, subagentTool("agent-X")) }
		if overtaken {
			drainBroadcasts(sub, 100*time.Millisecond) // the first ask's waiting
			read, _ := gateProcessRead(t)
			heldPast(t, read, ask, tool)
			sent := drainBroadcasts(sub, 100*time.Millisecond)
			for _, n := range sent {
				if n.Status == string(agentpkg.StatusWaiting) {
					t.Fatalf("broadcasts = %+v, want no waiting", sent)
				}
			}
			if len(sent) == 0 || sent[len(sent)-1].Status != string(agentpkg.StatusIdle) {
				t.Fatalf("broadcasts = %+v, want the last one idle", sent)
			}
			wantStatus(t, m, agentpkg.StatusIdle, "the ask was answered")
			return
		} else {
			ask()
			tool()
		}
		wantAnswered(t, m, sub)
	})
}

// The same when the second ask's write has landed and the tool call runs before
// that ask finishes.
func TestHookOrder_ToolAfterSecondAskWriteClearsWaiting(t *testing.T) {
	m := idleMainWithSubagent(t)
	sub := m.core.Events.AddTestSubscriber()
	t.Cleanup(func() { m.core.Events.RemoveTestSubscriber(sub) })
	postOK(t, m, permissionBy("agent-X"))
	written, orig := newHookGate(), afterHookPathFn
	afterHookPathFn = func(*Module, string) { written.hold() }
	t.Cleanup(func() { afterHookPathFn = orig })
	heldPast(t, written,
		func() { postOK(t, m, permissionBy("agent-X")) },
		func() { postOK(t, m, subagentTool("agent-X")) })
	wantAnswered(t, m, sub)
}

// writeAskTwice stores an ask's waiting with insertFrame, lets between run, and
// writes the same ask again with writeHookPath.
func writeAskTwice(t *testing.T, between func(*Module, EventRequest, store.Frame)) (bool, agentpkg.Status) {
	t.Helper()
	m := newTurnEndModule(t)
	req := EventRequest{TmuxPaneID: "%5", AgentType: "cc", SenderPID: 100, SenderStartTime: "t", identitySeq: m.frames.NextIdentitySeq()}
	frame, stale, err := m.insertFrame(req, agentpkg.LifecycleNone, 1, "", agentpkg.StatusWaiting, 1, 1)
	if err != nil || stale {
		t.Fatalf("insertFrame: stale = %v, err = %v", stale, err)
	}
	between(m, req, frame)
	row, stale, err := m.writeHookPath(req, frame, 1, "", agentpkg.StatusWaiting, 2)
	if err != nil || row == nil {
		t.Fatalf("writeHookPath: row = %v, err = %v", row, err)
	}
	return stale, row.Status
}

func TestHookOrder_SameAskWrittenTwiceIsNotStale(t *testing.T) {
	stale, got := writeAskTwice(t, func(*Module, EventRequest, store.Frame) {})
	if stale || got != agentpkg.StatusWaiting {
		t.Fatalf("stale = %v, status = %q, want false, waiting", stale, got)
	}
}

func TestHookOrder_ReleasedAskCannotWriteWaitingAgain(t *testing.T) {
	stale, got := writeAskTwice(t, func(m *Module, ask EventRequest, frame store.Frame) {
		release := ask
		release.identitySeq, release.statusSeq = m.frames.NextIdentitySeq(), ask.identitySeq
		if _, stale, err := m.writeHookPath(release, frame, 1, "", agentpkg.StatusIdle, 2); err != nil || stale {
			t.Fatalf("release: stale = %v, err = %v", stale, err)
		}
	})
	if !stale || got != agentpkg.StatusIdle {
		t.Fatalf("stale = %v, status = %q, want true, idle", stale, got)
	}
}
