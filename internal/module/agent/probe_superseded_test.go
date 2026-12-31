package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
)

// A probe decides under m.mu and writes after releasing it. Whatever reached
// the frame in between wins (#4448).

// supersededModule is newDispatcherTestModule with a codex whose PdxStop says
// idle, a running frame on %5, and hook run once in the probe's gap.
func supersededModule(t *testing.T, hook func(m *Module)) *Module {
	t.Helper()
	var m *Module
	orig := interruptBeforeProbeWriteFn
	// Registered first, so it runs after the dispatcher's goroutines are stopped.
	t.Cleanup(func() { interruptBeforeProbeWriteFn = orig })
	interruptBeforeProbeWriteFn = func(string) {
		if h := hook; h != nil {
			hook = nil
			h(m)
		}
	}
	m = newDispatcherTestModule(t)
	m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{{Code: "s1", Name: "work"}}}
	m.core = &core.Core{Events: core.NewEventsBroadcaster(), Tmux: m.tmux}
	m.registry = agentpkg.NewRegistry()
	m.registry.Register(&fakeProbeIntentAgentProvider{
		fakeAgentProvider: fakeAgentProvider{typeName: "codex", derive: func(name string, _ json.RawMessage) agentpkg.DeriveResult {
			status := agentpkg.StatusRunning
			if name == "PdxStop" {
				status = agentpkg.StatusIdle
			}
			return agentpkg.DeriveResult{Valid: true, Status: status}
		}},
		intents: []agentpkg.ProbeIntent{processDeadIntent()},
	})
	seedRunningFrame(t, m, "work", "%5", "codex", 4242)
	return m
}

func sendSupersedingHook(t *testing.T, m *Module, name string) {
	t.Helper()
	w := postHookEventAs(t, m, "codex", name, 4242, "Sun Apr 20 01:30:00 2026", `{}`)
	if w.Code != http.StatusOK {
		t.Errorf("%s answered %d: %s", name, w.Code, w.Body.String())
	}
}

// probeInGap runs a detector's error transition; pane "" is the session path.
func probeInGap(m *Module, pane string) (applied bool, drops []string) {
	applied, _ = applyProbeGuards(m, probeGuardArgs{
		Session:    "work",
		PaneID:     pane,
		AgentType:  "codex",
		Reason:     "probe-intent:test",
		Mapping:    mappingTo(agentpkg.StatusError),
		StaleCheck: staleAlways,
		OnDrop:     func(reason string) { drops = append(drops, reason) },
	})
	return applied, drops
}

func wantSuperseded(t *testing.T, m *Module, applied bool, drops []string, sub <-chan []byte, want agentpkg.Status) {
	t.Helper()
	if applied || len(drops) != 1 || drops[0] != "superseded" {
		t.Errorf("applied = %v, drops = %v, want false [superseded]", applied, drops)
	}
	f, err := m.frames.GetByIdentity("%5", 4242, "Sun Apr 20 01:30:00 2026")
	if err != nil || f == nil {
		t.Fatalf("frame: %v %v", f, err)
	}
	if f.Status != want {
		t.Errorf("frame status = %q, want %q", f.Status, want)
	}
	m.mu.Lock()
	cur := m.currentStatus["work"]
	m.mu.Unlock()
	if cur != want {
		t.Errorf("currentStatus = %q, want %q", cur, want)
	}
	for {
		select {
		case msg := <-sub:
			var env struct{ Type, Value string }
			var ev agentpkg.NormalizedEvent
			if json.Unmarshal(msg, &env) == nil && env.Type == "hook" &&
				json.Unmarshal([]byte(env.Value), &ev) == nil && ev.RawEventName == "probe-intent:test" {
				t.Errorf("the probe's event was sent: %s", env.Value)
			}
		default:
			return
		}
	}
}

var probePaths = map[string]string{"pane": "%5", "session": ""}

func TestProbeSuperseded_NewerHookWins(t *testing.T) {
	for name, pane := range probePaths {
		t.Run(name, func(t *testing.T) {
			m := supersededModule(t, func(m *Module) { sendSupersedingHook(t, m, "PdxStop") })
			sub := m.core.Events.AddTestSubscriber()
			applied, drops := probeInGap(m, pane)
			wantSuperseded(t, m, applied, drops, sub.SendCh(), agentpkg.StatusIdle)
		})
	}
}

// An answered ask moves the row from waiting under the ask's own number.
func TestProbeSuperseded_SameSeqNewStatusWins(t *testing.T) {
	for name, pane := range probePaths {
		t.Run(name, func(t *testing.T) {
			set := func(m *Module, s agentpkg.Status) {
				if err := m.frames.SetStatusInOrder("frame-work-codex", s, 5, 130); err != nil {
					t.Error(err)
				}
			}
			m := supersededModule(t, func(m *Module) {
				set(m, agentpkg.StatusRunning)
				m.mu.Lock()
				m.currentStatus["work"] = agentpkg.StatusRunning
				m.mu.Unlock()
			})
			set(m, agentpkg.StatusWaiting)
			m.mu.Lock()
			m.currentStatus["work"] = agentpkg.StatusWaiting
			m.mu.Unlock()
			sub := m.core.Events.AddTestSubscriber()
			applied, drops := probeInGap(m, pane)
			wantSuperseded(t, m, applied, drops, sub.SendCh(), agentpkg.StatusRunning)
		})
	}
}

// A refused transition leaves the detector armed: consumeSignals stops the
// spent one and starts a new generation.
func TestProbeSuperseded_DetectorRearms(t *testing.T) {
	m := supersededModule(t, func(m *Module) { sendSupersedingHook(t, m, "PdxUserPromptSubmit") })
	second := make(chan struct{})
	var arms atomic.Int32
	m.probeIntentDisp.startDetector = func(ctx context.Context, _ *Module, _ agentpkg.ProbeIntentKind, _ string, _ int, out chan<- agentpkg.Signal) {
		n := arms.Add(1)
		if n == 1 { // one-shot, like the production detector
			out <- agentpkg.Signal{Kind: agentpkg.ProbeIntentKindProcessDead, PaneAlive: true, PaneID: "%5", SenderPID: 4242}
			return
		}
		if n == 2 {
			close(second)
		}
		<-ctx.Done()
	}
	t.Cleanup(func() { m.probeIntentDisp.stopAll() })

	m.probeIntentDisp.applyStatus("work", "codex", agentpkg.StatusRunning)

	select {
	case <-second:
	case <-time.After(5 * time.Second):
		t.Fatal("the detector was not restarted")
	}
	cur, ok := readActiveIntent(m, "work", agentpkg.ProbeIntentKindProcessDead)
	if !ok || cur.generation < 2 {
		t.Fatalf("active intent = %+v %v, want a new generation", cur, ok)
	}
}
