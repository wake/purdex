package agent

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	agentcodex "github.com/wake/purdex/internal/agent/codex"
	agentopencode "github.com/wake/purdex/internal/agent/opencode"
	"github.com/wake/purdex/internal/tmux"
)

// turnRig is a module with the three real providers.
func turnRig(t *testing.T) *Module {
	t.Helper()
	m := delegationModuleWithRealCCProvider(t)
	m.registry.Register(agentcodex.NewProvider())
	m.registry.Register(agentopencode.NewProvider())
	return m
}

func turnBody(agentType, purdexName string, raw map[string]any) string {
	return strings.Replace(hookBgBody(purdexName, raw), `"agent_type":"cc"`, `"agent_type":"`+agentType+`"`, 1)
}

// sendTurn posts each (purdex name, raw) hook of agentType from the one sender.
func sendTurn(t *testing.T, m *Module, agentType, purdexName string, raw map[string]any) {
	t.Helper()
	sendBody(t, m, turnBody(agentType, purdexName, raw))
}

// turnEnd is the one stored conclusion, zero when there is none.
func turnEnd(m *Module) hookTurnEnd {
	m.modMu.Lock()
	defer m.modMu.Unlock()
	for _, e := range m.hookTurnEnds {
		return e
	}
	return hookTurnEnd{}
}

func wantTurnOutcome(t *testing.T, m *Module, want string) hookTurnEnd {
	t.Helper()
	e := turnEnd(m)
	if e.outcome != want {
		t.Fatalf("stored outcome = %q, want %q", e.outcome, want)
	}
	return e
}

var (
	idlePrompt = map[string]any{"notification_type": "idle_prompt"}
	abortedErr = map[string]any{"error": "MessageAbortedError"}
)

func TestHookTurn_Sources(t *testing.T) {
	cases := []struct {
		name, agent, event string
		raw                map[string]any
		want               string
	}{
		{"codex interrupt", "codex", "PdxInterrupt", map[string]any{}, agentpkg.OutcomeInterrupted},
		{"opencode abort", "opencode", "PdxStopFailure", abortedErr, agentpkg.OutcomeInterrupted},
		{"cc tool interrupted", "cc", "PdxPostToolUseFailure", map[string]any{"is_interrupt": true}, agentpkg.OutcomeInterrupted},
		{"cc stop failure", "cc", "PdxStopFailure", map[string]any{"error": "rate_limit", "error_details": "429"}, agentpkg.OutcomeFailed},
		{"opencode stop failure", "opencode", "PdxStopFailure", map[string]any{"error": "ProviderAuthError"}, agentpkg.OutcomeFailed},
		{"cc stop", "cc", "PdxStop", map[string]any{}, ""},
		{"cc prompt", "cc", "PdxUserPromptSubmit", map[string]any{}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := turnRig(t)
			sendTurn(t, m, tc.agent, "PdxSessionStart", map[string]any{"source": "startup"})
			sendTurn(t, m, tc.agent, "PdxUserPromptSubmit", map[string]any{})
			sendTurn(t, m, tc.agent, tc.event, tc.raw)
			e := wantTurnOutcome(t, m, tc.want)
			if (e.failure != nil) != (tc.want == agentpkg.OutcomeFailed) {
				t.Fatalf("failure = %+v for outcome %q", e.failure, tc.want)
			}
			if tc.name == "cc stop failure" && *e.failure != (agentpkg.TurnFailure{Kind: "rate_limit", Message: "429"}) {
				t.Fatalf("failure = %+v", *e.failure)
			}
		})
	}
}

// interruptedRig is a rig whose sender has just been interrupted (codex).
func interruptedRig(t *testing.T) *Module {
	t.Helper()
	m := turnRig(t)
	sendTurn(t, m, "codex", "PdxSessionStart", map[string]any{"source": "startup"})
	sendTurn(t, m, "codex", "PdxInterrupt", map[string]any{})
	wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	return m
}

func TestHookTurn_WhatDoesNotClearIt(t *testing.T) {
	t.Run("AnIdlePromptKeepsIt", func(t *testing.T) {
		m := interruptedRig(t)
		sendTurn(t, m, "codex", "PdxNotification", idlePrompt)
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	})
	t.Run("but a permission prompt does", func(t *testing.T) {
		m := interruptedRig(t)
		sendTurn(t, m, "codex", "PdxNotification", map[string]any{"notification_type": "permission_prompt"})
		wantTurnOutcome(t, m, "")
	})
	t.Run("an event without a status", func(t *testing.T) {
		m := interruptedRig(t)
		sendTurn(t, m, "codex", "PdxSubagentStart", map[string]any{"agent_id": "a1"})
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	})
	t.Run("the SessionEnd of an older run, which ends no frame", func(t *testing.T) {
		m := interruptedRig(t)
		sendTurn(t, m, "codex", "PdxSessionEnd", map[string]any{"session_id": "ses_old"})
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	})
	t.Run("ASubagentsFailureIsNotTheTurns", func(t *testing.T) {
		m := interruptedRig(t)
		sendTurn(t, m, "codex", "PdxStopFailure", map[string]any{"agent_id": "a1", "error": "x"})
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	})
}

func TestHookTurn_TheFrameGoneForgetsIt(t *testing.T) {
	m := turnRig(t)
	sendTurn(t, m, "codex", "PdxSessionStart", map[string]any{"source": "startup", "session_id": "ses_1"})
	sendTurn(t, m, "codex", "PdxInterrupt", map[string]any{"session_id": "ses_1"})
	wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	sendTurn(t, m, "codex", "PdxSessionEnd", map[string]any{"session_id": "ses_1"})
	m.modMu.Lock()
	defer m.modMu.Unlock()
	if n := len(m.hookTurnEnds); n != 0 {
		t.Fatalf("%d conclusions left for a gone frame", n)
	}
}

func TestHookTurn_MessageIsCutAt200Runes(t *testing.T) {
	m := turnRig(t)
	sendTurn(t, m, "cc", "PdxSessionStart", map[string]any{"source": "startup"})
	sendTurn(t, m, "cc", "PdxStopFailure", map[string]any{"error": "x", "error_details": strings.Repeat("錯", 201)})
	if got := wantTurnOutcome(t, m, agentpkg.OutcomeFailed).failure.Message; got != strings.Repeat("錯", 200) {
		t.Fatalf("message is %d bytes, want 200 runes", len(got))
	}
}

// noteTurn applies one hook stamped ts straight to noteHookTurn.
func noteTurn(m *Module, agentType, purdexName string, status agentpkg.Status, ts int64) {
	req := EventRequest{
		TmuxSession: "work", TmuxPaneID: "%5", SenderPID: 200, SenderStartTime: hookBgStart,
		AgentType: agentType, PurdexName: purdexName, RawEvent: json.RawMessage(`{}`), identitySeq: ts,
	}
	lifecycle := agentpkg.LifecycleNone
	if purdexName == "PdxStopFailure" {
		lifecycle = agentpkg.LifecycleStopFailure
	}
	m.noteHookTurn(req, lifecycle, agentpkg.DeriveResult{Valid: true, Status: status}, ts, time.Time{})
}

func TestHookTurn_Order(t *testing.T) {
	rig := func(t *testing.T, agentType string) *Module {
		m := turnRig(t)
		seedIdentityFrame(t, m, "%5", agentType, 200, hookBgStart, 1, "ses", "/w")
		return m
	}
	t.Run("ALateInterruptDoesNotCoverANewPrompt", func(t *testing.T) {
		m := rig(t, "codex")
		noteTurn(m, "codex", "PdxUserPromptSubmit", agentpkg.StatusRunning, 20)
		noteTurn(m, "codex", "PdxInterrupt", agentpkg.StatusIdle, 10)
		wantTurnOutcome(t, m, "")
	})
	t.Run("OpenCodeInterruptThenStopStaysInterrupted", func(t *testing.T) {
		m := rig(t, "opencode")
		noteTurn(m, "opencode", "PdxStopFailure", agentpkg.StatusIdle, 10)
		noteTurn(m, "opencode", "PdxStop", agentpkg.StatusIdle, 20)
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
		noteTurn(m, "opencode", "PdxUserPromptSubmit", agentpkg.StatusRunning, 30)
		wantTurnOutcome(t, m, "")
	})
	t.Run("OpenCodeStopHandledBeforeTheInterrupt", func(t *testing.T) {
		m := rig(t, "opencode")
		noteTurn(m, "opencode", "PdxStop", agentpkg.StatusIdle, 20)
		noteTurn(m, "opencode", "PdxStopFailure", agentpkg.StatusIdle, 10)
		wantTurnOutcome(t, m, agentpkg.OutcomeInterrupted)
	})
}

// A child frame's turn is a tool of the pane's agent, not the turn the pane shows.
func TestHookTurn_AChildFramesTurnIsNotNoted(t *testing.T) {
	m := turnRig(t)
	root := seedIdentityFrame(t, m, "%5", "cc", 100, "root-start", 1, "ses", "/w")
	child := seedIdentityFrame(t, m, "%5", "codex", 200, hookBgStart, 1, "ses2", "/w")
	child.ParentFrameID = root.FrameID
	if _, err := m.frames.Upsert(child); err != nil {
		t.Fatal(err)
	}
	noteTurn(m, "codex", "PdxInterrupt", agentpkg.StatusIdle, 10)
	wantTurnOutcome(t, m, "")
}

// The Esc path notes its interrupt itself, past noteHookTurn: same rule.
func TestHookTurn_AChildFramesEscIsNotNoted(t *testing.T) {
	m := turnRig(t)
	root := seedIdentityFrame(t, m, "%5", "cc", 100, "root-start", 1, "ses", "/w")
	child := seedIdentityFrame(t, m, "%5", "cc", 200, hookBgStart, 1, "ses2", "/w")
	child.ParentFrameID = root.FrameID
	if _, err := m.frames.Upsert(child); err != nil {
		t.Fatal(err)
	}
	req := EventRequest{TmuxPaneID: "%5", SenderPID: 200, SenderStartTime: hookBgStart, AgentType: "cc", identitySeq: 10}
	if out, err := m.idleInterruptedFrame(req, 10); err != nil || out != interruptWritten {
		t.Fatalf("idleInterruptedFrame = %v, %v; want it written", out, err)
	}
	wantTurnOutcome(t, m, "")
}

// An interrupt that arrived first but verified slower than the next prompt
// must not read as newer than it.
func TestHookTurn_SlowVerificationDoesNotOvertakeTheNextPrompt(t *testing.T) {
	for _, tc := range []struct {
		agentType, name string
		raw             map[string]any
	}{
		{"codex", "PdxInterrupt", map[string]any{"slow": true}},
		{"cc", "PdxPostToolUseFailure", map[string]any{"slow": true, "is_interrupt": true}},
	} {
		t.Run(tc.agentType, func(t *testing.T) {
			m := turnRig(t)
			seedIdentityFrame(t, m, "%5", tc.agentType, 200, hookBgStart, 1, "ses", "/w")
			inVerify, prompted := make(chan struct{}), make(chan struct{})
			orig := verifyEventFn
			verifyEventFn = func(_ *Module, req EventRequest) verifyDecision {
				if strings.Contains(string(req.RawEvent), "slow") {
					close(inVerify)
					<-prompted
				}
				return verifyDecision{Accepted: true}
			}
			t.Cleanup(func() { verifyEventFn = orig })
			done := make(chan struct{})
			go func() {
				defer close(done)
				sendTurn(t, m, tc.agentType, tc.name, tc.raw)
			}()
			<-inVerify
			sendTurn(t, m, tc.agentType, "PdxUserPromptSubmit", map[string]any{})
			close(prompted)
			<-done
			wantTurnOutcome(t, m, "")
		})
	}
}

// slowPlacements holds its first ListPanePlacements until release.
type slowPlacements struct {
	*tmux.FakeExecutor
	asked       atomic.Bool
	in, release chan struct{}
}

func (s *slowPlacements) ListPanePlacements(ctx context.Context) (map[string]tmux.PanePlacement, error) {
	if s.asked.CompareAndSwap(false, true) {
		close(s.in)
		<-s.release
	}
	return s.FakeExecutor.ListPanePlacements(ctx)
}

// The same for an interrupt whose session the daemon first had to look up.
func TestHookTurn_SlowPaneNamingDoesNotOvertakeTheNextPrompt(t *testing.T) {
	m := turnRig(t)
	seedIdentityFrame(t, m, "%5", "codex", 200, hookBgStart, 1, "ses", "/w")
	slow := &slowPlacements{FakeExecutor: m.tmux.(*tmux.FakeExecutor), in: make(chan struct{}), release: make(chan struct{})}
	m.tmux = slow
	done := make(chan struct{})
	go func() {
		defer close(done)
		sendBody(t, m, strings.Replace(turnBody("codex", "PdxInterrupt", map[string]any{}), `"tmux_session":"work",`, "", 1))
	}()
	<-slow.in
	sendTurn(t, m, "codex", "PdxUserPromptSubmit", map[string]any{})
	close(slow.release)
	<-done
	wantTurnOutcome(t, m, "")
}
