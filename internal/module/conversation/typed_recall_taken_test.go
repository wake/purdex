package conversation

import (
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// A recall right after a recall: until the transcript shows the pop, the feed still lists the rows that are no longer in
// Claude Code's queue, and Up on the empty input would bring up history.

func queueRowAt(op, content string, sec float64) string {
	return row(obj{"type": "queue-operation", "operation": op, "sessionId": sid, "content": content, "timestamp": at(sec)})
}

// takenEnv has recalled the rows once (id r1), on a clock the test steps.
func takenEnv(t *testing.T, popped string, rows ...string) (*recallEnv, *time.Time) {
	t.Helper()
	re := newRecallEnv(t, rows...)
	clock := time.Now()
	re.tune(func(tn *typedTuning) { tn.now = func() time.Time { return clock } })
	re.popped = popped
	re.ok(t, re.recall("r1"), popped)
	return re, &clock
}

func TestRecall_AgainBeforeThePopIsWrittenIsBusy(t *testing.T) {
	re, _ := takenEnv(t, "a\nb", queueRowAt("enqueue", "a  \t", 100), queueRowAt("enqueue", "b", 101))
	busy := func(id string) {
		t.Helper()
		errOf(t, re.recall(id), 429, "busy")
		if re.upCount() != 1 {
			t.Fatalf("Up pressed %d times", re.upCount())
		}
	}
	busy("r2")
	appendRows(t, re.path, queueRowAt("popAll", "a  \t", 102))
	busy("r3") // one of the two rows is written
	appendRows(t, re.path, queueRowAt("enqueue", "c", 103))
	busy("r4") // a new message beside an old row
	appendRows(t, re.path, queueRowAt("popAll", "b", 104))
	re.popped = "c"
	re.ok(t, re.recall("r5"), "c")
}

func TestRecall_OnceThePopIsWrittenRecallIsBackToNormal(t *testing.T) {
	re, _ := takenEnv(t, "a", queueRowAt("enqueue", "a", 100))
	appendRows(t, re.path, queueRowAt("popAll", "a", 102))
	errOf(t, re.recall("r2"), 409, "nothing_queued")
	appendRows(t, re.path, queueRowAt("enqueue", "a", 103))
	re.ok(t, re.recall("r3"), "a")

	// The same text queued again before any look: another At, another message.
	re, _ = takenEnv(t, "a", queueRowAt("enqueue", "a", 100))
	appendRows(t, re.path, queueRowAt("popAll", "a", 102), queueRowAt("enqueue", "a", 103))
	re.ok(t, re.recall("r2"), "a")

	// Another text at the very same time is another message too.
	re, _ = takenEnv(t, "a", queueRowAt("enqueue", "a", 100))
	appendRows(t, re.path, queueRowAt("popAll", "a", 102), queueRowAt("enqueue", "z", 100))
	re.popped = "z"
	re.ok(t, re.recall("r2"), "z")
}

func TestRecall_TheTakenRowsExpire(t *testing.T) {
	re, clock := takenEnv(t, "a", queueRowAt("enqueue", "a  \t", 100)) // matched as Up pops it
	start := *clock
	*clock = start.Add(recallTakenTTL - time.Millisecond)
	errOf(t, re.recall("r2"), 429, "busy")
	*clock = start.Add(recallTakenTTL)
	re.ok(t, re.recall("r3"), "a") // the transcript never updated: Up again
	if re.upCount() != 2 {
		t.Fatalf("Up pressed %d times", re.upCount())
	}
}

// Only a text that came back is remembered.
func TestRecall_AFailedRecallTakesNothing(t *testing.T) {
	for name, popped := range map[string]string{"mismatch": "history", "unknown": ""} {
		t.Run(name, func(t *testing.T) {
			re := newRecallEnv(t, queueRowAt("enqueue", "a", 100))
			re.popped = popped
			if w := re.recall("r1"); name == "mismatch" {
				errOf(t, w, 409, "recall_mismatch")
			} else {
				re.unknown(t, w, "recall_empty")
			}
			re.comp.set("")
			re.popped = "a"
			re.ok(t, re.recall("r2"), "a")
		})
	}
}

func TestRecallTaken_BySessionAndBounded(t *testing.T) {
	var tk recallTaken
	now := time.Now()
	queue := []ccnorm.Queued{{At: 1, Text: "a", Source: ccnorm.QueuedUser}}
	taken := []recalledRow{{At: 1, Text: "a"}}
	tk.put("s1", taken, now)
	if tk.pending("s2", queue, now) {
		t.Fatal("another session is held back")
	}
	if !tk.pending("s1", queue, now) {
		t.Fatal("its own rows must be pending")
	}
	if tk.pending("s1", nil, now) || tk.pending("s1", queue, now) {
		t.Fatal("rows that left the queue are forgotten")
	}
	tk.put("old", taken, now)
	tk.put("new", taken, now.Add(recallTakenTTL))
	if _, ok := tk.m["old"]; ok || len(tk.m) != 1 {
		t.Fatalf("expired sessions stay: %v", tk.m)
	}
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				tk.put(strconv.Itoa(i), taken, now)
				tk.pending(strconv.Itoa(i), queue, now)
			}
		}()
	}
	wg.Wait()
}
