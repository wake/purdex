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

// A dropped row may still be in Claude Code's queue: the cut holds until it has certainly left.
func TestQueueCut_HoldsUntilTheDroppedRowsLeft(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qin(60, "remove", fmt.Sprintf("m%d", maxQueueEntries)))
	wantCut(t, n, true, "49 kept, 1 dropped")
	for i := 0; i < maxQueueEntries-1; i++ {
		feed(t, n, qop(float64(61+i), "dequeue"))
	}
	wantCut(t, n, true, "none kept, 1 dropped")
	feed(t, n, qop(200, "dequeue"))
	wantCut(t, n, false, "the dropped one dequeued")
}

func TestQueueCut_AnUnmatchedRemoveAccountsForADroppedRow(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qin(60, "remove", "m0"), qop(61, "dequeue"))
	wantCut(t, n, false, "the dropped one removed, 49 kept")
}

func TestQueueCut_Cleared(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qin(60, "popAll", "x"))
	wantCut(t, n, false, "popAll")
	n = enqueued(t, maxQueueEntries+1)
	feed(t, n, userRow("u1", 60, "typed now"))
	wantCut(t, n, false, "a typed prompt: the queue is empty")
}

// An unread line may have been an enqueue: the rows are hidden, not known to have left.
func TestQueueCut_RowsHiddenByAnOversizeLineAreStillMissing(t *testing.T) {
	n := enqueued(t, 2)
	n.skipOversize(maxLineBytes + 1)
	wantCut(t, n, true, "after the oversize line")
	feed(t, n, qop(60, "dequeue"), qop(61, "dequeue"))
	wantCut(t, n, false, "both left")
}
