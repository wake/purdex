package conversation

import (
	"testing"
	"time"
)

// Send now right after a recall (#4693): until the transcript shows the pop, the feed still lists rows that are no longer in
// Claude Code's queue. The keys would meet an empty queue and the answer would say sent_now.

func TestSendNow_BeforeTheRecallsPopIsWrittenIsBusy(t *testing.T) {
	re, _ := takenEnv(t, "a\nb", queueRowAt("enqueue", "a  \t", 100), queueRowAt("enqueue", "b", 101))
	busy := func(id string) {
		t.Helper()
		answer(t, re.sendNow(id), 429, "refused", "", "busy")
		if n := re.sendNowKeys(); n != 0 {
			t.Fatalf("keys pressed %d times", n)
		}
	}
	busy("sn1")
	appendRows(t, re.path, queueRowAt("popAll", "a  \t", 102))
	busy("sn2") // one of the two rows is written
	appendRows(t, re.path, queueRowAt("enqueue", "c", 103))
	busy("sn3") // a new message beside an old row
	appendRows(t, re.path, queueRowAt("popAll", "b", 104))
	sentNow(t, re.sendNow("sn3")) // the refusal was not recorded: the same id is a fresh try
	if n := re.sendNowKeys(); n != 1 {
		t.Fatalf("keys pressed %d times, want once", n)
	}
}

func TestSendNow_OnceTheRecallsPopIsWrittenTheQueueIsEmpty(t *testing.T) {
	re, _ := takenEnv(t, "a", queueRowAt("enqueue", "a", 100))
	appendRows(t, re.path, queueRowAt("popAll", "a", 102))
	answer(t, re.sendNow("sn1"), 409, "refused", "", "nothing_queued")
	appendRows(t, re.path, queueRowAt("enqueue", "a", 103)) // the same text again is another message
	sentNow(t, re.sendNow("sn2"))
}

func TestSendNow_TheTakenRowsExpire(t *testing.T) {
	re, clock := takenEnv(t, "a", queueRowAt("enqueue", "a", 100))
	start := *clock
	*clock = start.Add(recallTakenTTL - time.Millisecond)
	answer(t, re.sendNow("sn1"), 429, "refused", "", "busy")
	*clock = start.Add(recallTakenTTL)
	sentNow(t, re.sendNow("sn2")) // a transcript that never updates does not block send now for good
}
