package agent

// #4389: consumers drop a frame older than the last one they saw, so a hook frame is stamped in send order.

import (
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
)

// gateEventsDelete holds the next hook after the handler took its time and wrote its frame, before the emit slot.
func gateEventsDelete(t *testing.T) *hookGate {
	t.Helper()
	g, orig := newHookGate(), eventsDeleteFn
	eventsDeleteFn = func(m *Module, sessionName string) error {
		g.hold()
		return orig(m, sessionName)
	}
	t.Cleanup(func() { eventsDeleteFn = orig })
	return g
}

func nextFrame(t *testing.T, sub *core.EventSubscriber) agentpkg.NormalizedEvent {
	t.Helper()
	return readBroadcastNormalized(t, sub, 30*time.Second, "code-work")
}

func TestHookStamp_StopOvertakenByAModFrameIsNewerThanIt(t *testing.T) {
	m := runningRootModule(t)
	sub := wireBroadcastSubscriber(t, m)
	got := make(chan NotifyEvent, 16)
	t.Cleanup(m.SubscribeNotify(func(ev NotifyEvent) { got <- ev }))

	heldPast(t, gateEventsDelete(t),
		func() { rootHook(t, m, "PdxStop", "S1", `,"last_assistant_message":"done"`) },
		func() { m.emitCodeState("code-work", "work", "mod_live", nil) })

	sent := []agentpkg.NormalizedEvent{nextFrame(t, sub), nextFrame(t, sub)}
	if sent[0].RawEventName != "mod_live" || sent[1].RawEventName != "PdxStop" {
		t.Fatalf("sent = %+v, want mod_live then PdxStop", sent)
	}
	if sent[1].BroadcastTs <= sent[0].BroadcastTs {
		t.Errorf("wire: Stop ts %d is not after the mod frame's %d", sent[1].BroadcastTs, sent[0].BroadcastTs)
	}
	mod, stop := wantNotify(t, got).Event, wantNotify(t, got).Event
	if mod.RawEventName != "mod_live" || stop.RawEventName != "PdxStop" || stop.BroadcastTs <= mod.BroadcastTs {
		t.Errorf("notify: %s ts %d then %s ts %d, want the Stop newer", mod.RawEventName, mod.BroadcastTs, stop.RawEventName, stop.BroadcastTs)
	}
	if stop.ArrivedAt <= 0 || stop.ArrivedAt > mod.BroadcastTs/int64(time.Millisecond) {
		t.Errorf("Stop ArrivedAt = %d, want its arrival, before the mod frame's %d", stop.ArrivedAt, mod.BroadcastTs)
	}
}

// The workbook's line is found by this time, so it is the turn end's own, not one taken after verification.
func TestHookStamp_StopArrivedAtIsItsTurnEndTime(t *testing.T) {
	m := runningRootModule(t)
	wireBroadcastSubscriber(t, m)
	got := make(chan NotifyEvent, 16)
	t.Cleanup(m.SubscribeNotify(func(ev NotifyEvent) { got <- ev }))
	ends := make(chan TurnEndEvent, 16)
	t.Cleanup(m.SubscribeTurnEnd(func(ev TurnEndEvent) { ends <- ev }))

	g := gateVerification(t, "PdxStop")
	done := startHook(func() { rootHook(t, m, "PdxStop", "S1", `,"last_assistant_message":"done"`) })
	await(t, g.entered, "the Stop to be held in verification")
	for held := time.Now().UnixMilli(); time.Now().UnixMilli() < held+2; {
	}
	close(g.release)
	await(t, done, "the Stop")

	stop := wantNotify(t, got).Event
	select {
	case end := <-ends:
		if stop.RawEventName != "PdxStop" || stop.ArrivedAt != end.At {
			t.Errorf("notify %s ArrivedAt = %d, want the turn end's At %d", stop.RawEventName, stop.ArrivedAt, end.At)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("no TurnEndEvent")
	}
}

// The SPA's rebuild record orders launches by this time, so a SessionStart with provenance keeps its arrival.
func TestHookStamp_SessionStartWithProvenanceKeepsItsArrivalTime(t *testing.T) {
	m := newTurnEndModule(t)
	sub := wireBroadcastSubscriber(t, m)
	startSession(t, m, "S1")
	if n := nextFrame(t, sub); n.RawEventName != "PdxSessionStart" {
		t.Fatalf("first frame = %+v, want S1's SessionStart", n)
	}

	heldPast(t, gateEventsDelete(t),
		func() { rootHook(t, m, "PdxSessionStart", "S2", `,"source":"clear"`) },
		func() { rootHook(t, m, "PdxUserPromptSubmit", "S2", "") })

	sent := []agentpkg.NormalizedEvent{nextFrame(t, sub), nextFrame(t, sub)}
	var newer, start agentpkg.NormalizedEvent
	for _, n := range sent {
		switch n.RawEventName {
		case "PdxUserPromptSubmit":
			newer = n
		case "PdxSessionStart":
			start = n
		}
	}
	if start.Detail["pdx_provenance"] == nil || newer.BroadcastTs == 0 {
		t.Fatalf("sent = %+v, want the prompt and a SessionStart with provenance", sent)
	}
	if start.BroadcastTs >= newer.BroadcastTs {
		t.Errorf("SessionStart ts %d is not before the later hook's %d", start.BroadcastTs, newer.BroadcastTs)
	}
}
