package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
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

// probeEvents drains the probe's frames off the bus.
func probeEvents(sub <-chan []byte) (out []agentpkg.NormalizedEvent) {
	for {
		select {
		case msg := <-sub:
			var env struct{ Type, Value string }
			var ev agentpkg.NormalizedEvent
			if json.Unmarshal(msg, &env) == nil && env.Type == "hook" &&
				json.Unmarshal([]byte(env.Value), &ev) == nil && ev.RawEventName == "probe-intent:test" {
				out = append(out, ev)
			}
		default:
			return out
		}
	}
}

func wantSessionLight(t *testing.T, m *Module, when string, want agentpkg.Status) {
	t.Helper()
	if got, _ := m.AgentStatus("work"); got != string(want) {
		t.Errorf("%s: AgentStatus = %q, want %q", when, got, want)
	}
}

func deleteSeededFrame(t *testing.T, m *Module) {
	t.Helper()
	if err := m.frames.Delete("frame-work-codex"); err != nil {
		t.Error(err)
	}
}

func TestProbeSuperseded_DeletedFrameSendsNothing(t *testing.T) {
	m := supersededModule(t, func(m *Module) { deleteSeededFrame(t, m) })
	sub := m.core.Events.AddTestSubscriber()
	applied, drops := probeInGap(m, "")
	if applied || len(drops) != 1 || drops[0] != "superseded" {
		t.Errorf("applied = %v, drops = %v, want false [superseded]", applied, drops)
	}
	if got := probeEvents(sub.SendCh()); len(got) != 0 {
		t.Errorf("the probe's event was sent: %+v", got)
	}
}

// The light must not say what the database does not say yet.
func TestProbeSuperseded_LightMovesOnlyAfterTheWrite(t *testing.T) {
	m := supersededModule(t, func(m *Module) { wantSessionLight(t, m, "before the write", agentpkg.StatusRunning) })
	if applied, drops := probeInGap(m, ""); !applied {
		t.Fatalf("not applied: %v", drops)
	}
	wantSessionLight(t, m, "after the write", agentpkg.StatusError)
}

func TestProbeSuperseded_SecondDetectorOnTheSameBaselineWins(t *testing.T) {
	var second bool
	m := supersededModule(t, func(m *Module) {
		second, _ = applyProbeGuards(m, probeGuardArgs{
			Session: "work", AgentType: "codex", Reason: "probe-intent:second",
			Mapping: mappingTo(agentpkg.StatusIdle), StaleCheck: staleAlways,
		})
	})
	sub := m.core.Events.AddTestSubscriber()
	applied, drops := probeInGap(m, "")
	if !second {
		t.Error("the second detector was not applied")
	}
	wantSuperseded(t, m, applied, drops, sub.SendCh(), agentpkg.StatusIdle)
}

// wantMinimal: the probe applied and, with no projection to build from, sent
// the bare frame; the session's light is want.
func wantMinimal(t *testing.T, m *Module, applied bool, sub <-chan []byte, want agentpkg.Status) {
	t.Helper()
	if !applied {
		t.Error("applied = false, want true")
	}
	got := probeEvents(sub)
	if len(got) != 1 || got[0].Status != string(agentpkg.StatusError) || got[0].Source != "" {
		t.Errorf("events = %+v, want one minimal error frame", got)
	}
	wantSessionLight(t, m, "after the probe", want)
}

// syncedIdle stands for a newer hook whose emit slot has synced the light.
func syncedIdle(m *Module) {
	m.mu.Lock()
	m.currentStatus["work"] = agentpkg.StatusIdle
	m.mu.Unlock()
}

func TestProbeSuperseded_MinimalFrame(t *testing.T) {
	t.Run("no projection", func(t *testing.T) {
		m := supersededModule(t, nil)
		deleteSeededFrame(t, m)
		sub := m.core.Events.AddTestSubscriber()
		applied, _ := probeInGap(m, "")
		wantMinimal(t, m, applied, sub.SendCh(), agentpkg.StatusError)
	})
	t.Run("write failed", func(t *testing.T) {
		m := supersededModule(t, func(m *Module) {
			if err := m.events.Close(); err != nil {
				t.Error(err)
			}
		})
		sub := m.core.Events.AddTestSubscriber()
		applied, _ := probeInGap(m, "")
		wantMinimal(t, m, applied, sub.SendCh(), agentpkg.StatusRunning)
	})
	t.Run("slot read failed", func(t *testing.T) {
		m := supersededModule(t, nil)
		// Only the emit slot reads through this seam; the mod gate's read does not.
		orig := projectionForSessionFn
		t.Cleanup(func() { projectionForSessionFn = orig })
		projectionForSessionFn = func(*Module, string, string) (*SessionProjection, error) {
			return nil, errors.New("boom")
		}
		sub := m.core.Events.AddTestSubscriber()
		applied, _ := probeInGap(m, "")
		wantMinimal(t, m, applied, sub.SendCh(), agentpkg.StatusRunning)
	})
	t.Run("no projection, newer light in the gap", func(t *testing.T) {
		m := supersededModule(t, syncedIdle)
		deleteSeededFrame(t, m)
		sub := m.core.Events.AddTestSubscriber()
		applied, _ := probeInGap(m, "")
		wantMinimal(t, m, applied, sub.SendCh(), agentpkg.StatusIdle)
	})
	t.Run("slot read failed, newer light synced", func(t *testing.T) {
		m := supersededModule(t, nil)
		orig := projectionForSessionFn
		t.Cleanup(func() { projectionForSessionFn = orig })
		projectionForSessionFn = func(m *Module, _, _ string) (*SessionProjection, error) {
			syncedIdle(m)
			return nil, errors.New("boom")
		}
		sub := m.core.Events.AddTestSubscriber()
		applied, _ := probeInGap(m, "")
		wantMinimal(t, m, applied, sub.SendCh(), agentpkg.StatusIdle)
	})
}

// A frame that cannot be read is retried later, not treated as no frame.
func TestProbeSuperseded_UnreadableBaselineIsDropped(t *testing.T) {
	m := supersededModule(t, nil)
	m.listFramesFn = func() ([]store.Frame, error) { return nil, errors.New("boom") }
	sub := m.core.Events.AddTestSubscriber()
	applied, drops := probeInGap(m, "")
	if applied || len(drops) != 1 || drops[0] != "read-failed" {
		t.Errorf("applied = %v, drops = %v, want false [read-failed]", applied, drops)
	}
	if got := probeEvents(sub.SendCh()); len(got) != 0 {
		t.Errorf("the probe's event was sent: %+v", got)
	}
	wantSessionLight(t, m, "after the probe", agentpkg.StatusRunning)
}
