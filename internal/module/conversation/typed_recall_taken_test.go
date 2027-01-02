package conversation

import (
	"os"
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
	if tk.pending("s1", nil, now) || !tk.pending("s1", queue, now) {
		t.Fatal("a look that misses the rows must not forget them")
	}
	tk.put("s1", []recalledRow{{At: 2, Text: "b"}}, now.Add(10*time.Second))
	second := []ccnorm.Queued{{At: 2, Text: "b", Source: ccnorm.QueuedUser}}
	for _, c := range []struct {
		after        time.Duration
		first, later bool
	}{{10 * time.Second, true, true}, {recallTakenTTL, false, true}, {recallTakenTTL + 10*time.Second, false, false}} {
		at := now.Add(c.after)
		if got, got2 := tk.pending("s1", queue, at), tk.pending("s1", second, at); got != c.first || got2 != c.later {
			t.Fatalf("after %v: first %v second %v, want %v %v", c.after, got, got2, c.first, c.later)
		}
	}
	tk.put("s1", taken, now.Add(recallTakenTTL))
	if n := len(tk.m["s1"]); n != 2 {
		t.Fatalf("s1 holds %d batches, want the unexpired two", n)
	}
	tk.put("new", taken, now.Add(3*recallTakenTTL))
	if _, ok := tk.m["s1"]; ok || len(tk.m) != 1 {
		t.Fatalf("expired sessions stay: %d", len(tk.m))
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

// rewrite replaces the transcript's queue rows, as a look that reads another state of the file sees it.
func (re *recallEnv) rewrite(t *testing.T, rows ...string) {
	t.Helper()
	data := idleTurns(1)
	for _, r := range rows {
		data += r + "\n"
	}
	if err := os.WriteFile(re.path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A look that does not see the taken rows proves nothing: they block again if they come back in time, also after a
// later recall.
func TestRecall_TakenRowsThatComeBackStillBlock(t *testing.T) {
	a, b := queueRowAt("enqueue", "a", 100), queueRowAt("enqueue", "b", 101)
	re, _ := takenEnv(t, "a", a)
	re.rewrite(t)
	errOf(t, re.recall("r2"), 409, "nothing_queued")
	re.rewrite(t, a)
	errOf(t, re.recall("r3"), 429, "busy")
	if re.upCount() != 1 {
		t.Fatalf("Up pressed %d times", re.upCount())
	}
	re.rewrite(t, b)
	re.popped = "b"
	re.ok(t, re.recall("r4"), "b")
	re.rewrite(t, a)
	errOf(t, re.recall("r5"), 429, "busy")
	if re.upCount() != 2 {
		t.Fatalf("Up pressed %d times", re.upCount())
	}
}
