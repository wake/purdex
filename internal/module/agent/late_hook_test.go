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

// runLateHook posts PostToolUse, waits until it is held (entered closes), runs
// Stop to completion, then lets PostToolUse go on to its write.
func runLateHook(t *testing.T, m *Module, entered <-chan struct{}, release chan<- struct{}) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		postLateHook(t, m, "PdxPostToolUse")
	}()
	<-entered
	postLateHook(t, m, "PdxStop")
	close(release)
	<-done
}

// holdInVerification makes the named hook wait in verification.
func holdInVerification(t *testing.T, purdexName string) (entered, release chan struct{}) {
	t.Helper()
	entered, release = make(chan struct{}), make(chan struct{})
	orig := verifyEventFn
	verifyEventFn = func(_ *Module, req EventRequest) verifyDecision {
		if req.PurdexName == purdexName {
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
	entered, release := make(chan struct{}), make(chan struct{})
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

// A refused hook is silent: no frame on the wire, none on the notify feed.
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

// A Stop overtaken by the next prompt still ended its turn: the light stays
// running, but the turn-end event (and its text) is not lost.
func TestLateHook_OvertakenStopStillPublishesTurnEnd(t *testing.T) {
	m := newTurnEndModule(t)
	startSession(t, m, "S1")
	withProcessTree(t, map[int]int{100: 999})
	got := make(chan TurnEndEvent, 4)
	defer m.SubscribeTurnEnd(func(ev TurnEndEvent) { got <- ev })()
	entered, release := holdInVerification(t, "PdxStop")
	done := make(chan struct{})
	go func() {
		defer close(done)
		postHookEvent(t, m, "PdxStop", 100, "t100", `{"hook_event_name":"Stop","session_id":"S1","cwd":"/w","last_assistant_message":"done"}`)
	}()
	<-entered
	postHookEvent(t, m, "PdxUserPromptSubmit", 100, "t100", `{"hook_event_name":"UserPromptSubmit","session_id":"S1","cwd":"/w"}`)
	close(release)
	<-done
	frames, err := m.frames.ListAll()
	if err != nil || len(frames) != 1 || frames[0].Status != agentpkg.StatusRunning {
		t.Fatalf("frames = %+v (%v), want one, running", frames, err)
	}
	select {
	case ev := <-got:
		if ev.Text != "done" {
			t.Fatalf("turn end = %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the overtaken Stop published no turn end")
	}
}

// A main-conversation hook that arrived before a subagent's permission ask must
// not drop the record that lets that subagent clear its own waiting.
func TestLateHook_DoesNotDropANewerSubagentWait(t *testing.T) {
	m := newLateHookModule(t)
	ask := EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{"agent_id":"a1"}`), identitySeq: 2}
	m.noteWaiting(ask, agentpkg.StatusRunning)
	m.dropWait(EventRequest{TmuxPaneID: "%5", identitySeq: 1})
	m.noteWaiting(EventRequest{TmuxPaneID: "%5", RawEvent: json.RawMessage(`{}`), identitySeq: 1}, agentpkg.StatusIdle)
	if _, ok := m.takeSubagentWait(ask, false); !ok {
		t.Fatal("an older hook dropped the newer wait")
	}
	m.dropWait(EventRequest{TmuxPaneID: "%5", identitySeq: 3})
	if _, ok := m.takeSubagentWait(ask, false); ok {
		t.Fatal("a newer hook must drop the wait")
	}
}
