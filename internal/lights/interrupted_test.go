package lights

import (
	"testing"
	"time"

	"github.com/wake/purdex/internal/modevents"
)

// turns plays (type, data) pairs one second apart and returns the state.
func turns(pairs ...[2]string) *StreamState {
	s := NewStreamState("s")
	for i, p := range pairs {
		playAt(s, int64(i+1), p[0], p[1], t0.Add(time.Duration(i)*time.Second))
	}
	return s
}

var (
	abortT1   = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":true}`}
	inferT1   = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":true,"inferred":true}`}
	abortT2   = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t2","reason":"answer","aborted":true}`}
	answerT1  = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":false}`}
	answerT2  = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t2","reason":"answer","aborted":false}`}
	retractT1 = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"answer","aborted":false,"retracted":true}`}
	inferT2   = [2]string{modevents.TypeTurnComplete, `{"turn_id":"t2","reason":"answer","aborted":true,"inferred":true}`}
	startT2   = [2]string{modevents.TypeTurnStart, `{"turn_id":"t2"}`}
)

func wantInterrupted(t *testing.T, s *StreamState, want bool) {
	t.Helper()
	if s.Interrupted() != want {
		t.Errorf("Interrupted() = %v, want %v", s.Interrupted(), want)
	}
}

func TestInterrupted_SetByAnAbortedTurn(t *testing.T) {
	wantInterrupted(t, turns(), false)
	wantInterrupted(t, turns(abortT1), true)
}

// An inferred interrupt can be taken back; the conversation's record of one
// (AbortedAt) cannot, and the transcript has its own marker for this one.
func TestInterrupted_AnInferredOneLeavesAbortedAtAlone(t *testing.T) {
	s := turns(inferT1)
	wantInterrupted(t, s, true)
	if !s.AbortedAt.IsZero() {
		t.Errorf("AbortedAt = %v, want zero", s.AbortedAt)
	}
}

func TestInterrupted_RetractedClearsAnInferredOne(t *testing.T) {
	wantInterrupted(t, turns(inferT1, retractT1), false)
}

func TestInterrupted_ARetractionNamingAnotherTurnChangesNothing(t *testing.T) {
	wantInterrupted(t, turns(inferT1, [2]string{modevents.TypeTurnComplete, `{"turn_id":"t9","aborted":false,"retracted":true}`}), true)
}

func TestInterrupted_ARetractionNeverTakesBackAConfirmedAbort(t *testing.T) {
	for _, s := range []*StreamState{turns(abortT1, retractT1), turns(inferT1, abortT1, retractT1)} {
		wantInterrupted(t, s, true)
		if s.AbortedAt.IsZero() {
			t.Error("AbortedAt was cleared")
		}
	}
}

// The completion it takes back was lost: the running turn must not end for it.
func TestInterrupted_ARetractionEndsNoTurn(t *testing.T) {
	for _, data := range []string{retractT1[1], `{"reason":"answer","aborted":false,"retracted":true}`} {
		s := turns(startT2, [2]string{modevents.TypeTurnComplete, data})
		if s.TurnID != "t2" || s.Status() != "running" {
			t.Errorf("after %s: turn %q, %s; want t2 running", data, s.TurnID, s.Status())
		}
	}
}

func TestInterrupted_AnOrdinarySecondCompleteOfTheSameTurnKeepsIt(t *testing.T) {
	wantInterrupted(t, turns(abortT1, answerT1), true)
}

func TestInterrupted_ALateRetractionOfAnOlderTurnChangesNothing(t *testing.T) {
	wantInterrupted(t, turns(inferT1, startT2, inferT2, retractT1), true)
}

func TestInterrupted_ALateAbortOfAnOlderTurnChangesNothing(t *testing.T) {
	s := turns(answerT1, startT2, answerT2, abortT1)
	wantInterrupted(t, s, false)
	if !s.AbortedAt.IsZero() {
		t.Errorf("AbortedAt = %v, want zero", s.AbortedAt)
	}
}

func TestInterrupted_AHeartbeatThatNamedTheNextTurnThenALateRetraction(t *testing.T) {
	s := turns(inferT1, [2]string{modevents.TypeHeartbeat, `{"turn_id":"t2"}`}, inferT2, retractT1)
	wantInterrupted(t, s, true)
}

func TestInterrupted_ALostTurnStartDoesNotCarryItOver(t *testing.T) {
	wantInterrupted(t, turns(abortT1, answerT2), false)
}

func TestInterrupted_ClearedByTurnStart(t *testing.T) {
	wantInterrupted(t, turns(abortT1, startT2), false)
}

func TestInterrupted_ClearedByAHeartbeatNamingATurn(t *testing.T) {
	wantInterrupted(t, turns(abortT1, [2]string{modevents.TypeHeartbeat, `{"turn_id":"t2"}`}), false)
}

func TestInterrupted_KeptByAnIdleHeartbeat(t *testing.T) {
	wantInterrupted(t, turns(abortT1, [2]string{modevents.TypeHeartbeat, `{}`}), true)
}

func TestInterrupted_ClearedBySessionSwitch(t *testing.T) {
	wantInterrupted(t, turns(abortT1, [2]string{modevents.TypeSessionSwitch, `{}`}), false)
}

func TestInterrupted_ASubagentNeverSetsIt(t *testing.T) {
	sub := [2]string{modevents.TypeTurnComplete, `{"turn_id":"s1","aborted":true,"agent_id":"ag-1"}`}
	wantInterrupted(t, turns(sub), false)
}

// The re-emit worker runs only for a change Apply reports: a retraction leaves the light idle, so the conclusion itself
// must count.
func TestInterrupted_AChangeOfTheConclusionAloneIsAChange(t *testing.T) {
	s := NewStreamState("s")
	apply := func(seq int64, data string) bool {
		ev := e(modevents.TypeTurnComplete, data)
		ev.Seq, ev.At = seq, t0.UnixMilli()
		return s.Apply(ev, t0)
	}
	apply(1, `{"turn_id":"t1","reason":"answer","aborted":true,"inferred":true}`)
	if apply(2, `{"turn_id":"t1","reason":"answer","aborted":true,"inferred":true}`) {
		t.Error("the same conclusion again reads as a change")
	}
	if !apply(3, `{"turn_id":"t1","reason":"answer","aborted":false,"retracted":true}`) {
		t.Error("a retraction is not reported as a change: the clients would keep the interrupted light")
	}
}
