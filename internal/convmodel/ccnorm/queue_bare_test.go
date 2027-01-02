package ccnorm

import (
	"fmt"
	"reflect"
	"testing"
)

const (
	notice1 = "<task-notification><task-id>n1</task-id></task-notification>"
	notice2 = "<task-notification><task-id>n2</task-id></task-notification>"
)

// bare is an enqueue row with no content at all.
func bare(sec float64) []byte { return qop(sec, "enqueue") }

func wantQueue(t *testing.T, n *Normalizer, hidden int, shown ...string) {
	t.Helper()
	if got := texts(queuedOf(n)); !reflect.DeepEqual(got, shown) || n.HiddenQueued() != hidden {
		t.Fatalf("shown %v hidden %d, want %v hidden %d", got, n.HiddenQueued(), shown, hidden)
	}
}

func TestQueueBare_HoldsItsPlaceAheadOfAUserMessage(t *testing.T) {
	n := norm(t, bare(1), qin(2, "enqueue", "mine"))
	wantQueue(t, n, 1, "user:mine")
	feed(t, n, qop(3, "dequeue"))
	wantQueue(t, n, 0, "user:mine")
	feed(t, n, qop(4, "dequeue"))
	wantQueue(t, n, 0)
	if got := n.Stats().Skipped["queue:content"]; got != 0 {
		t.Fatalf("queue:content = %d", got)
	}
}

func TestQueueBare_NonStringContentIsAPlaceholder(t *testing.T) {
	n := norm(t, qop(1, "enqueue", with("content", []any{"x"})), qop(2, "enqueue", with("content", nil)))
	wantQueue(t, n, 2)
}

func TestQueue_DequeueTakesTaskNotificationsLast(t *testing.T) {
	n := norm(t, qin(1, "enqueue", notice1), qin(2, "enqueue", "mine"), qop(3, "dequeue"))
	wantQueue(t, n, 1)
	// only notifications left: the oldest goes
	n = norm(t, qin(1, "enqueue", notice1), qin(2, "enqueue", notice2), qop(3, "dequeue"))
	wantQueue(t, n, 1)
	if n.queue[0].Text != notice2 {
		t.Fatalf("kept %q, want the newer one", n.queue[0].Text)
	}
}

func TestQueue_DequeueKeepsOtherHarnessTagsInOrder(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "<system-reminder>x</system-reminder>"), qin(2, "enqueue", "mine"), qop(3, "dequeue"))
	wantQueue(t, n, 0, "user:mine")
}

func TestQueueBare_ContentRemoveTakesThePlaceholderBeforeTheClassFallback(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), bare(2), qin(3, "remove", peerMsg))
	wantQueue(t, n, 0, "user:mine")
	// the single queued user message would be the class fallback's pick
	n = norm(t, qin(1, "enqueue", "mine"), bare(2), qin(3, "remove", "something else"))
	wantQueue(t, n, 0, "user:mine")
}

func TestQueueBare_AnExactMatchWinsOverThePlaceholder(t *testing.T) {
	n := norm(t, bare(1), qin(2, "enqueue", "mine"), qin(3, "remove", "mine"))
	wantQueue(t, n, 1)
}

func TestQueueBare_ContentlessRemoveTakesOnlyAPlaceholder(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), bare(2), qop(3, "remove"))
	wantQueue(t, n, 0, "user:mine")
	if got := n.Stats().Skipped["queue:content"]; got != 0 {
		t.Fatalf("queue:content = %d", got)
	}
	n = norm(t, qin(1, "enqueue", "mine"), qin(2, "enqueue", notice1), qop(3, "remove"))
	wantQueue(t, n, 1, "user:mine")
	if got := n.Stats().Skipped["queue:content"]; got != 1 {
		t.Fatalf("queue:content = %d", got)
	}
}

func TestQueueBare_CountsTowardsTheCap(t *testing.T) {
	n := enqueued(t, maxQueueEntries-1)
	feed(t, n, bare(60))
	wantCut(t, n, true, "real rows plus a placeholder")
	if got := n.HiddenQueued(); got != 1 {
		t.Fatalf("hidden = %d", got)
	}
	lines := [][]byte{bare(0)}
	for i := 0; i < maxQueueEntries; i++ {
		lines = append(lines, qin(float64(i+1), "enqueue", fmt.Sprintf("m%d", i)))
	}
	n = norm(t, lines...)
	if n.HiddenQueued() != 0 || len(queuedOf(n)) != maxQueueEntries || n.Stats().Skipped["queue:overflow"] != 1 {
		t.Fatalf("hidden %d shown %d skipped %v", n.HiddenQueued(), len(queuedOf(n)), n.Stats().Skipped)
	}
}

func TestQueueBare_ClearedByPopAllAndAnIdlePromptNotByTheTurnEnd(t *testing.T) {
	n := norm(t, bare(1), qin(2, "popAll", "x"))
	wantQueue(t, n, 0)
	n = norm(t, userRow("u0", 0.1, "go"), assistantRow("a0", 0.2, "m", textBlock("working")), bare(1),
		turnDuration("d0", 2, 100))
	wantQueue(t, n, 1)
	feed(t, n, userRow("u1", 3, "typed now"))
	wantQueue(t, n, 0)
}
