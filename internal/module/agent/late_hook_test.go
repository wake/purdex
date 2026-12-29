package agent

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// newLateHookModule derives running from PdxPostToolUse and idle from PdxStop.
func newLateHookModule(t *testing.T) *Module {
	t.Helper()
	m := newIdentityTestModule(t)
	p := &fakeIdentifyingAgentProvider{}
	p.typeName = "cc"
	p.derive = func(name string, _ json.RawMessage) agentpkg.DeriveResult {
		status := agentpkg.StatusRunning
		if name == "PdxStop" {
			status = agentpkg.StatusIdle
		}
		return agentpkg.DeriveResult{Valid: true, Status: status}
	}
	m.registry = agentpkg.NewRegistry() // Get returns the first match, so the base module's cc provider has to go
	m.registry.Register(p)
	seedFrame(t, m, "%5", "cc", 100, "t100", 10)
	return m
}

func postLateHook(t *testing.T, m *Module, purdexName string) {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"tmux_session": "work", "tmux_pane_id": "%5", "sender_pid": 100, "sender_start_time": "t100",
		"purdex_name": purdexName, "agent_type": "cc",
		"raw_event": map[string]any{"hook_event_name": strings.TrimPrefix(purdexName, "Pdx"), "session_id": "s1", "cwd": "/w", "last_assistant_message": "done"},
	})
	if err != nil {
		t.Errorf("marshal: %v", err)
		return
	}
	w := httptest.NewRecorder()
	m.handleEvent(w, httptest.NewRequest("POST", "/api/agent/event", bytes.NewReader(body)))
	if w.Code != http.StatusOK {
		t.Errorf("%s: status = %d (body %s)", purdexName, w.Code, w.Body.String())
	}
}

// overtake runs older until it is held (entered closes), runs newer to
// completion, then lets older go on to its end.
func overtake(entered <-chan struct{}, release chan<- struct{}, older, newer func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		older()
	}()
	<-entered
	newer()
	close(release)
	<-done
}

// runLateHook lets a Stop overtake a PostToolUse.
func runLateHook(t *testing.T, m *Module, entered <-chan struct{}, release chan<- struct{}) {
	t.Helper()
	overtake(entered, release, func() { postLateHook(t, m, "PdxPostToolUse") }, func() { postLateHook(t, m, "PdxStop") })
}

// holdFirstProcessRead holds the next hook between its broadcastTs and its write.
func holdFirstProcessRead(t *testing.T) (entered, release chan struct{}) {
	t.Helper()
	entered, release = make(chan struct{}), make(chan struct{})
	origVerify, origInfo := verifyEventFn, readProcessInfoFn
	verifyEventFn = func(*Module, EventRequest) verifyDecision { return verifyDecision{Accepted: true} }
	var once sync.Once
	readProcessInfoFn = func(pid int) (agentpkg.ProcessInfo, error) {
		first := false
		once.Do(func() { first = true })
		if first {
			close(entered)
			<-release
		}
		return agentpkg.ProcessInfo{PID: pid, PPID: 1}, nil
	}
	t.Cleanup(func() { verifyEventFn, readProcessInfoFn = origVerify, origInfo })
	return entered, release
}

// holdInVerification makes the hook whose name or payload contains match wait in verification.
func holdInVerification(t *testing.T, match string) (entered, release chan struct{}) {
	t.Helper()
	entered, release = make(chan struct{}), make(chan struct{})
	orig := verifyEventFn
	verifyEventFn = func(_ *Module, req EventRequest) verifyDecision {
		if req.PurdexName == match || strings.Contains(string(req.RawEvent), match) {
			close(entered)
			<-release
		}
		return verifyDecision{Accepted: true}
	}
	t.Cleanup(func() { verifyEventFn = orig })
	return entered, release
}

func assertStillIdle(t *testing.T, m *Module) {
	t.Helper()
	if got := loadFrame(t, m, "%5", 100, "t100").Status; got != agentpkg.StatusIdle {
		t.Errorf("frame status = %q, want idle: the older PostToolUse wrote over the newer Stop", got)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if got := m.currentStatus["work"]; got != agentpkg.StatusIdle {
		t.Errorf("currentStatus = %q, want idle", got)
	}
}

// #4359: the older hook is slow in verification, before its broadcastTs is
// taken, so its timestamp is NEWER than Stop's: no clock comparison catches it.
func TestLateHook_SlowVerificationDoesNotWriteOlderStatus(t *testing.T) {
	m := newLateHookModule(t)
	entered, release := holdInVerification(t, "PdxPostToolUse")
	runLateHook(t, m, entered, release)
	assertStillIdle(t, m)
}

// #4359 as filed: the older hook has its broadcastTs and is overtaken before
// its write (the process read in applyFrameEvent sits in that window).
func TestLateHook_OvertakenBeforeWriteDoesNotWriteOlderStatus(t *testing.T) {
	m := newLateHookModule(t)
	entered, release := holdFirstProcessRead(t)
	runLateHook(t, m, entered, release)
	assertStillIdle(t, m)
}

// Control: with nothing newer in flight the same PostToolUse does move the
// light, so the tests above are not green because the hook never writes.
func TestLateHook_PostToolUseAloneWritesRunning(t *testing.T) {
	m := newLateHookModule(t)
	orig := verifyEventFn
	verifyEventFn = func(*Module, EventRequest) verifyDecision { return verifyDecision{Accepted: true} }
	t.Cleanup(func() { verifyEventFn = orig })
	postLateHook(t, m, "PdxPostToolUse")
	if got := loadFrame(t, m, "%5", 100, "t100").Status; got != agentpkg.StatusRunning {
		t.Errorf("frame status = %q, want running", got)
	}
}

// A refused hook that changes nothing about the light sends no frame at all.
func TestLateHook_RefusedHookSendsNothing(t *testing.T) {
	m := newLateHookModule(t)
	sub := wireBroadcastSubscriber(t, m)
	entered, release := holdInVerification(t, "PdxPostToolUse")
	runLateHook(t, m, entered, release)
	if n := readBroadcastNormalized(t, sub, 2*time.Second, "code-work"); n.RawEventName != "PdxStop" || n.Status != "idle" {
		t.Fatalf("first frame = %s %s, want the Stop's idle", n.RawEventName, n.Status)
	}
	expectNoBroadcast(t, sub, 100*time.Millisecond)
}

// A Stop overtaken by the next prompt still ended its turn: the turn-end event
// goes out once, with its own text, while the status, the wire and the notify
// feed only ever show the prompt.
func TestLateHook_OvertakenStopStillPublishesTurnEnd(t *testing.T) {
	m := newTurnEndModule(t)
	startSession(t, m, "S1")
	withProcessTree(t, map[int]int{100: 999})
	sub := wireBroadcastSubscriber(t, m)
	ends, notes := make(chan TurnEndEvent, 4), make(chan NotifyEvent, 4)
	defer m.SubscribeTurnEnd(func(ev TurnEndEvent) { ends <- ev })()
	defer m.SubscribeNotify(func(ev NotifyEvent) { notes <- ev })()
	entered, release := holdInVerification(t, "PdxStop")
	overtake(entered, release, func() {
		postHookEvent(t, m, "PdxStop", 100, "t100", `{"hook_event_name":"Stop","session_id":"S1","cwd":"/w","last_assistant_message":"done"}`)
	}, func() {
		postHookEvent(t, m, "PdxUserPromptSubmit", 100, "t100", `{"hook_event_name":"UserPromptSubmit","session_id":"S1","cwd":"/w"}`)
	})
	frames, err := m.frames.ListAll()
	if err != nil || len(frames) != 1 || frames[0].Status != agentpkg.StatusRunning {
		t.Fatalf("frames = %+v (%v), want one, running", frames, err)
	}
	select {
	case ev := <-ends:
		if ev.Text != "done" || ev.SessionID != "S1" {
			t.Fatalf("turn end = %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the overtaken Stop published no turn end")
	}
	select {
	case ev := <-notes:
		if ev.Event.RawEventName != "PdxUserPromptSubmit" {
			t.Fatalf("notify feed = %s, want the prompt", ev.Event.RawEventName)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the prompt reached no notify feed")
	}
	if n := readBroadcastNormalized(t, sub, 2*time.Second, "code-work"); n.RawEventName != "PdxUserPromptSubmit" {
		t.Fatalf("first frame = %s, want the prompt", n.RawEventName)
	}
	expectNoBroadcast(t, sub, 100*time.Millisecond)
	if len(ends) != 0 || len(notes) != 0 {
		t.Fatalf("%d more turn ends, %d more notify events, want none", len(ends), len(notes))
	}
}

// OpenCode sends a Stop next to an abort. When the abort arrived first and is
// refused, its conclusion still counts, so the light did change: the current
// one goes out, under no name or detail of the late event.
func TestLateHook_RefusedAbortStillConcludesTheTurn(t *testing.T) {
	m := turnRig(t)
	sendTurn(t, m, "opencode", "PdxSessionStart", map[string]any{"source": "startup"})
	sendTurn(t, m, "opencode", "PdxUserPromptSubmit", map[string]any{})
	sub := wireBroadcastSubscriber(t, m)
	entered, release := holdInVerification(t, "PdxStopFailure")
	overtake(entered, release, func() {
		sendTurn(t, m, "opencode", "PdxStopFailure", abortedErr)
	}, func() {
		sendTurn(t, m, "opencode", "PdxStop", map[string]any{})
	})
	wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	if n := readBroadcastNormalized(t, sub, 2*time.Second, "code-work"); n.RawEventName != "PdxStop" || n.Outcome != "" {
		t.Fatalf("first frame = %s %q, want the Stop with no conclusion", n.RawEventName, n.Outcome)
	}
	n := readBroadcastNormalized(t, sub, 2*time.Second, "code-work")
	if n.RawEventName != "stale" || n.Status != "idle" || n.Outcome != agentpkg.OutcomeInterrupted || len(n.Detail) != 0 {
		t.Fatalf("second frame = %+v, want the current light, interrupted", n)
	}
	expectNoBroadcast(t, sub, 100*time.Millisecond)
}

// A main-conversation hook that arrived before a subagent's permission ask must
// not drop the record that lets that subagent clear its own waiting.
func TestLateHook_DoesNotDropANewerSubagentWait(t *testing.T) {
	m := newLateHookModule(t)
	ask := EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{"agent_id":"a1"}`), identitySeq: 2}
	m.noteWaiting(ask, agentpkg.StatusRunning)
	m.dropWait(EventRequest{TmuxPaneID: "%5", identitySeq: 1})
	m.noteWaiting(EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{}`), identitySeq: 1}, agentpkg.StatusIdle)
	older := ask
	older.identitySeq = 1
	if _, ok := m.takeSubagentWait(older, true); ok {
		t.Fatal("an older hook of the same agent took the newer wait")
	}
	if _, ok := m.takeSubagentWait(ask, false); !ok {
		t.Fatal("an older hook dropped the newer wait")
	}
	m.dropWait(EventRequest{TmuxPaneID: "%5", identitySeq: 3})
	if _, ok := m.takeSubagentWait(ask, false); ok {
		t.Fatal("a newer hook must drop the wait")
	}
}

// A subagent's permission ask that is not written yet gives it no say: its tool
// call must not clear the waiting the main conversation caused.
func TestLateHook_AskNotWrittenGivesNoSayOverTheWait(t *testing.T) {
	m := idleMainWithSubagent(t)
	sendBody(t, m, permissionBy(""))
	entered, release := holdFirstProcessRead(t)
	overtake(entered, release, func() { sendBody(t, m, permissionBy("agent-X")) }, func() {
		sendBody(t, m, subagentTool("agent-X"))
		if got := findCCFrameRow(t, m).Status; got != agentpkg.StatusWaiting {
			t.Errorf("status = %q, want the main waiting kept", got)
		}
	})
}

// A Stop of the old conversation, slow in verification, must not put its
// background work on the one a /clear started.
func TestLateHook_RefusedStopLeavesNoBackground(t *testing.T) {
	m := turnRig(t)
	sendBody(t, m, hookBgSessionStart("startup"))
	entered, release := holdInVerification(t, "monitor")
	overtake(entered, release, func() {
		sendBody(t, m, hookBgStop([]map[string]any{{"id": "x", "type": "monitor", "status": "running"}}, 0))
	}, func() {
		sendBody(t, m, hookBgSessionStart("clear"))
		sendBody(t, m, hookBgStop(nil, 0))
	})
	m.modMu.Lock()
	defer m.modMu.Unlock()
	if len(m.hookBackground) != 0 || len(m.hookBgCount) != 0 {
		t.Fatalf("background = %v %v, want none", m.hookBackground, m.hookBgCount)
	}
}

// A frame that ends right after the refusal does not turn the event back into
// an ordinary one.
func TestLateHook_RefusalSurvivesTheFrameEnding(t *testing.T) {
	m := newLateHookModule(t)
	f := loadFrame(t, m, "%5", 100, "t100")
	f.StatusSeq = 9
	if _, _, err := m.frames.UpsertIfUnchanged(f, f.LastSeenAt); err != nil {
		t.Fatal(err)
	}
	orig := afterHookPathFn
	afterHookPathFn = func(m *Module, frameID string) { _, _ = m.frames.DeleteIfUnchanged(frameID, f.LastSeenAt) }
	t.Cleanup(func() { afterHookPathFn = orig })
	origInfo := readProcessInfoFn
	readProcessInfoFn = func(pid int) (agentpkg.ProcessInfo, error) { return agentpkg.ProcessInfo{PID: pid, PPID: 1}, nil }
	t.Cleanup(func() { readProcessInfoFn = origInfo })
	_, meta, err := m.applyFrameEvent(EventRequest{TmuxSession: "work", TmuxPaneID: "%5", SenderPID: 100, SenderStartTime: "t100",
		AgentType: "cc", PurdexName: "PdxPostToolUse", RawEvent: json.RawMessage(`{}`), identitySeq: 1},
		agentpkg.DeriveResult{Valid: true, Status: agentpkg.StatusRunning}, time.Now().UnixNano())
	if err != nil || !meta.StaleHook {
		t.Fatalf("meta = %+v (%v), want StaleHook", meta, err)
	}
}

// The other writers of a hook status leave their number too, so an older
// general hook cannot cover them.
func TestLateHook_EveryHookStatusWriterIsNumbered(t *testing.T) {
	cases := []struct {
		name, event, raw string
		seeded           bool
	}{
		{"created frame", "PdxStop", `{"hook_event_name":"Stop","session_id":"S1","cwd":"/w"}`, false},
		{"SessionStart", "PdxSessionStart", `{"hook_event_name":"SessionStart","session_id":"S1","cwd":"/w","source":"clear"}`, true},
		{"Esc", "PdxPostToolUseFailure", `{"hook_event_name":"PostToolUseFailure","session_id":"S1","cwd":"/w","is_interrupt":true}`, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := newTurnEndModule(t)
			withProcessTree(t, map[int]int{100: 999})
			if c.seeded {
				startSession(t, m, "S1")
				postHookEvent(t, m, "PdxUserPromptSubmit", 100, "t100", `{"hook_event_name":"UserPromptSubmit","session_id":"S1","cwd":"/w"}`)
			}
			entered, release := holdInVerification(t, "PdxPostToolUse")
			overtake(entered, release, func() {
				postHookEvent(t, m, "PdxPostToolUse", 100, "t100", `{"hook_event_name":"PostToolUse","session_id":"S1","cwd":"/w","tool_name":"Read"}`)
			}, func() {
				postHookEvent(t, m, c.event, 100, "t100", c.raw)
			})
			frames, err := m.frames.ListAll()
			if err != nil || len(frames) != 1 || frames[0].Status != agentpkg.StatusIdle {
				t.Fatalf("frames = %+v (%v), want one, idle", frames, err)
			}
		})
	}
}

// Between a waiting's frame write and its record, the record there is an older
// waiting's: it must not clear the new one.
func TestLateHook_OlderWaitRecordDoesNotClearANewerWaiting(t *testing.T) {
	m := idleMainWithSubagent(t)
	sendBody(t, m, permissionBy("agent-X"))
	f := findCCFrameRow(t, m)
	f.Status, f.StatusSeq = agentpkg.StatusWaiting, m.frames.NextIdentitySeq() // the main ask, written and not noted yet
	if err := m.frames.UpdateHookPath(f); err != nil {
		t.Fatal(err)
	}
	sendBody(t, m, subagentTool("agent-X"))
	if got := findCCFrameRow(t, m).Status; got != agentpkg.StatusWaiting {
		t.Fatalf("status = %q, want the newer waiting kept", got)
	}
}

// The re-sent light is read by session name and sent by session id: when the
// name has passed to another session, nothing is sent.
func TestLateHook_ResendSkipsANameThatMovedOn(t *testing.T) {
	m := newLateHookModule(t)
	sub := wireBroadcastSubscriber(t, m)
	req := EventRequest{TmuxSession: "work", TmuxSessionID: "$9", TmuxPaneID: "%5", RawEvent: json.RawMessage(`{}`)}
	m.finishStaleHook(httptest.NewRecorder(), req, beginHookTrace(m.traceSink, req))
	expectNoBroadcast(t, sub, 100*time.Millisecond)
	req.TmuxSessionID = ""
	m.finishStaleHook(httptest.NewRecorder(), req, beginHookTrace(m.traceSink, req))
	readBroadcastNormalized(t, sub, 2*time.Second, "code-work")
}
