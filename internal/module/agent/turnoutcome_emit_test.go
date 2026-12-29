package agent

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	agentcc "github.com/wake/purdex/internal/agent/cc"
	"github.com/wake/purdex/internal/modevents"
)

func TestTurnOutcome(t *testing.T) {
	failure := &agentpkg.TurnFailure{Kind: "rate_limit", Message: "429"}
	failed := hookTurnEnd{outcome: agentpkg.OutcomeFailed, failure: failure}
	stopped := hookTurnEnd{outcome: agentpkg.OutcomeInterrupted}
	modStopped, modDone := &modLight{interrupted: true}, &modLight{}
	const none, intr, fail = "", agentpkg.OutcomeInterrupted, agentpkg.OutcomeFailed
	cases := []struct {
		name   string
		status agentpkg.Status
		mod    *modLight
		edged  bool
		hook   hookTurnEnd
		want   string
	}{
		{"error, hook failed", agentpkg.StatusError, nil, false, failed, fail},
		{"error, hook failed, live mod", agentpkg.StatusError, modDone, false, failed, fail},
		{"error, hook failed before the turn the mod is on", agentpkg.StatusError, &modLight{turnStartedAt: time.Unix(1, 0)}, false, failed, none},
		{"error, hook silent", agentpkg.StatusError, modStopped, false, hookTurnEnd{}, none},
		{"error, hook interrupted", agentpkg.StatusError, nil, false, stopped, none},
		{"idle, mod interrupted", agentpkg.StatusIdle, modStopped, false, hookTurnEnd{}, intr},
		{"idle, live mod overrules the hook", agentpkg.StatusIdle, modDone, false, stopped, none},
		{"idle, edged", agentpkg.StatusIdle, modStopped, true, stopped, none},
		{"idle, no mod, hook interrupted", agentpkg.StatusIdle, nil, false, stopped, intr},
		{"idle, no mod, hook failed", agentpkg.StatusIdle, nil, false, failed, none},
		{"running", agentpkg.StatusRunning, modStopped, false, stopped, none},
		{"waiting", agentpkg.StatusWaiting, nil, false, failed, none},
	}
	for _, tc := range cases {
		got, f := turnOutcome(tc.status, tc.mod, tc.edged, tc.hook)
		if got != tc.want || (f != nil) != (tc.want == fail) {
			t.Errorf("%s: turnOutcome = %q, %+v; want %q", tc.name, got, f, tc.want)
		}
	}
}

// outcomeRig is a worker rig with the real cc provider and the sender's frame
// (the one hookBgBody names) on sid1.
func outcomeRig(t *testing.T) *workerRig {
	t.Helper()
	r := newWorkerRig(t)
	r.m.registry.Register(agentcc.NewProvider(nil, nil, nil, nil))
	seedIdentityFrame(t, r.m, "%5", "cc", 200, hookBgStart, 10, modSID1, "/w")
	return r
}

func (r *workerRig) modSeq(seq int64, typ, data string) {
	ev := modEv(modSID1, typ, data)
	ev.Seq = seq
	feedMod(r.m, modStrm, ev)
}

func (r *workerRig) ccHook(t *testing.T, purdexName string, raw map[string]any) {
	t.Helper()
	sendBody(t, r.m, hookBgBody(purdexName, raw))
}

const (
	completeAborted = `{"turn_id":"t1","reason":"answer","aborted":true}`
	completeError   = `{"turn_id":"t1","reason":"error"}`
)

// outcomes is "status:outcome" of every emit, in order.
func outcomes(got []emitted) string {
	out := make([]string, len(got))
	for i, e := range got {
		out[i] = e.Ev.Status + ":" + e.Ev.Outcome
	}
	return strings.Join(out, " ")
}

func wantOutcomes(t *testing.T, what string, got []emitted, want string) {
	t.Helper()
	if g := outcomes(got); g != want {
		t.Fatalf("%s: emits [%s], want [%s]", what, g, want)
	}
}

func TestModInterrupt_OneFrame(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.round()
	r.drain(t)
	r.advance(10 * time.Second)

	r.ccHook(t, "PdxPostToolUseFailure", map[string]any{"is_interrupt": true})
	r.round()
	wantOutcomes(t, "hook first", r.drain(t), "running:")

	r.modSeq(3, modevents.TypeTurnComplete, completeAborted)
	r.round()
	wantOutcomes(t, "mod", r.drain(t), "idle:interrupted")
}

// Only the conclusion changes on a retraction; it must still be re-sent.
func TestModRetract_ResendsWithoutOutcome(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.modSeq(3, modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":true,"inferred":true}`)
	r.round()
	wantOutcomes(t, "aborted", r.drain(t), "idle:interrupted")

	r.modSeq(4, modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":false,"retracted":true}`)
	r.round()
	wantOutcomes(t, "retracted", r.drain(t), "idle:")
}

func TestFailure_ReasonWithALiveMod(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.modSeq(3, modevents.TypeTurnComplete, completeError)
	r.round()
	wantOutcomes(t, "mod alone", r.drain(t), "error:")

	r.ccHook(t, "PdxStopFailure", map[string]any{"error": "rate_limit", "error_details": "429"})
	got := r.drain(t)
	wantOutcomes(t, "hook", got, "error:failed")
	if f := got[0].Ev.Failure; f == nil || *f != (agentpkg.TurnFailure{Kind: "rate_limit", Message: "429"}) {
		t.Fatalf("failure = %+v", f)
	}
}

func TestFailure_KindIsCapped(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.modSeq(3, modevents.TypeTurnComplete, completeError)
	r.round()
	r.drain(t)

	r.ccHook(t, "PdxStopFailure", map[string]any{"error": strings.Repeat("錯", 65)})
	got := r.drain(t)
	wantOutcomes(t, "hook", got, "error:failed")
	if f := got[0].Ev.Failure; f == nil || f.Kind != strings.Repeat("錯", 64) {
		t.Fatalf("failure = %+v, want a kind of 64 runes", f)
	}
}

// The next turn fails too, its hooks lost: the reason on record is not its.
func TestFailure_AnEarlierTurnsReasonIsNotReused(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.modSeq(3, modevents.TypeTurnComplete, completeError)
	r.ccHook(t, "PdxStopFailure", map[string]any{"error": "rate_limit", "error_details": "429"})
	r.round()
	r.drain(t)

	r.advance(10 * time.Second)
	r.modSeq(4, modevents.TypeTurnStart, `{"turn_id":"t2"}`)
	r.round()
	wantOutcomes(t, "the next turn", r.drain(t), "running:")
	r.modSeq(5, modevents.TypeTurnComplete, `{"turn_id":"t2","reason":"error"}`)
	r.round()
	wantOutcomes(t, "its failure", r.drain(t), "error:")
}

// The Stop edge says idle without a conclusion until the mod has spoken or
// the edge ran out, whichever side of the mod's abort it lands on.
func TestOutcome_StopEdge(t *testing.T) {
	t.Run("before the abort", func(t *testing.T) {
		r := outcomeRig(t)
		r.modRunning()
		r.round()
		r.drain(t)
		r.advance(10 * time.Second)

		r.ccHook(t, "PdxStop", map[string]any{})
		wantOutcomes(t, "edge", r.drain(t), "idle:")
		r.advance(time.Second)
		r.modSeq(3, modevents.TypeTurnComplete, completeAborted)
		r.round()
		wantOutcomes(t, "mod", r.drain(t), "idle:interrupted")
	})
	t.Run("after the abort", func(t *testing.T) {
		r := outcomeRig(t)
		r.modRunning()
		r.modSeq(3, modevents.TypeTurnComplete, completeAborted)
		r.round()
		r.drain(t)
		r.advance(time.Second)

		r.ccHook(t, "PdxStop", map[string]any{})
		wantOutcomes(t, "edge", r.drain(t), "idle:")
		r.advance(hookEdgeTTL + time.Second)
		r.round()
		wantOutcomes(t, "edge expired", r.drain(t), "idle:interrupted")
	})
}

func TestOutcome_ClearedFrameCarriesNone(t *testing.T) {
	r := outcomeRig(t)
	r.m.emitSession(kindHook, "code-work", "work", func(*SessionProjection) (agentpkg.NormalizedEvent, bool) {
		return agentpkg.NormalizedEvent{
			Status:  string(agentpkg.StatusClear),
			Outcome: agentpkg.OutcomeFailed,
			Failure: &agentpkg.TurnFailure{Kind: "x"},
		}, true
	})
	got := r.drain(t)
	wantOutcomes(t, "cleared", got, "clear:")
	if got[0].Ev.Failure != nil {
		t.Fatalf("failure = %+v on a cleared frame", got[0].Ev.Failure)
	}
}

func TestOutcome_Snapshot(t *testing.T) {
	r := outcomeRig(t)
	r.modRunning()
	r.modSeq(3, modevents.TypeTurnComplete, completeAborted)
	r.m.sendSnapshot(r.sub)
	wantOutcomes(t, "snapshot", r.drain(t), "idle:interrupted")
}

func TestOutcome_OmittedFromTheWire(t *testing.T) {
	b, err := json.Marshal(agentpkg.NormalizedEvent{Status: "idle"})
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"outcome"`, `"failure"`} {
		if strings.Contains(string(b), key) {
			t.Fatalf("%s on the wire with no conclusion: %s", key, b)
		}
	}
}

// The worker re-sends on a digest change, so another reason is another digest.
func TestOutcome_AnotherFailureIsAnotherDigest(t *testing.T) {
	failed := func(kind, message string) lightsDigest {
		return lightsDigestOf(nil, agentpkg.NormalizedEvent{Outcome: agentpkg.OutcomeFailed, Failure: &agentpkg.TurnFailure{Kind: kind, Message: message}})
	}
	if failed("rate_limit", "429") == failed("rate_limit", "529") || failed("rate_limit", "429") == failed("overloaded", "429") {
		t.Fatal("two failures with different reasons have one digest")
	}
}
