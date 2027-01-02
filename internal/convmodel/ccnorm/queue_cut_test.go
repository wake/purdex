package ccnorm

import (
	"fmt"
	"testing"
)

func enqueued(t *testing.T, count int) *Normalizer {
	t.Helper()
	var lines [][]byte
	for i := 0; i < count; i++ {
		lines = append(lines, qin(float64(i), "enqueue", fmt.Sprintf("m%d", i)))
	}
	return norm(t, lines...)
}

func wantCut(t *testing.T, n *Normalizer, want bool, when string) {
	t.Helper()
	if got := n.QueueCut(); got != want {
		t.Fatalf("%s: QueueCut = %v, want %v", when, got, want)
	}
}

func TestQueueCut_AtTheCap(t *testing.T) {
	wantCut(t, enqueued(t, maxQueueEntries-1), false, "one short")
	wantCut(t, enqueued(t, maxQueueEntries), true, "full")
	n := enqueued(t, maxQueueEntries-1)
	feed(t, n, qin(60, "enqueue", sysMsg))
	wantCut(t, n, true, "hidden rows count")
}

func TestQueueCut_DroppingBackUnderTheCapClears(t *testing.T) {
	n := enqueued(t, maxQueueEntries)
	feed(t, n, qop(60, "dequeue"))
	wantCut(t, n, false, "nothing was ever missed")
}

// No count of dequeues or removes says a dropped row left: only an emptied queue does.
func TestQueueCut_OverflowHoldsUntilTheQueueIsKnownEmpty(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qin(60, "remove", "no such text"))
	wantCut(t, n, true, "an unmatched remove at the cap")
	for i := 0; i <= maxQueueEntries; i++ {
		feed(t, n, qop(float64(61+i), "dequeue"))
	}
	wantCut(t, n, true, "all kept rows dequeued, and one more")
}

func TestQueueCut_AnUnmatchedRemoveUnderTheCapDoesNotClear(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qop(60, "dequeue"), qop(61, "dequeue"), qin(62, "remove", "no such text"))
	wantCut(t, n, true, "48 kept, several users: the remove matched nothing")
}

func TestQueueCut_Cleared(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qin(60, "popAll", "x"))
	wantCut(t, n, true, "popAll proves one message left, not an empty queue")
	n = enqueued(t, maxQueueEntries+1)
	feed(t, n, userRow("u1", 60, "typed now"))
	wantCut(t, n, false, "a typed prompt: the queue is empty")
}

// An unread line may have been an enqueue, whatever was queued then, on either path that skips one.
func TestQueueCut_AnOversizeLineMayHaveBeenAnEnqueue(t *testing.T) {
	for name, skip := range map[string]func(n *Normalizer){
		"Feed":         func(n *Normalizer) { _, _ = n.Feed(n.Next(), make([]byte, maxLineBytes+1)) },
		"skipOversize": func(n *Normalizer) { n.skipOversize(maxLineBytes + 1) },
	} {
		empty := enqueued(t, 0)
		skip(empty)
		wantCut(t, empty, true, name+" on an empty queue")
		n := enqueued(t, 1)
		skip(n)
		feed(t, n, qop(60, "dequeue"))
		wantCut(t, n, true, name+" after A, then A dequeued")
	}
}
