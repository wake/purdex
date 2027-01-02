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

// wantQueue checks what is held (placeholders included), what HiddenQueued counts and what is shown.
func wantQueue(t *testing.T, n *Normalizer, held, hidden int, shown ...string) {
	t.Helper()
	if got := texts(queuedOf(n)); len(n.queue) != held || n.HiddenQueued() != hidden || !reflect.DeepEqual(got, shown) {
		t.Fatalf("held %d hidden %d shown %v, want %d %d %v", len(n.queue), n.HiddenQueued(), got, held, hidden, shown)
	}
}

func TestQueueBare_HoldsItsPlaceAheadOfAUserMessage(t *testing.T) {
	n := norm(t, bare(1), qin(2, "enqueue", "mine"))
	wantQueue(t, n, 2, 0, "user:mine")
	feed(t, n, qop(3, "dequeue"))
	wantQueue(t, n, 1, 0, "user:mine")
	feed(t, n, qop(4, "dequeue"))
	wantQueue(t, n, 0, 0)
	if got := n.Stats().Skipped["queue:content"]; got != 0 {
		t.Fatalf("queue:content = %d", got)
	}
}

func TestQueueBare_NonStringContentIsAPlaceholder(t *testing.T) {
	n := norm(t, qop(1, "enqueue", with("content", []any{"x"})), qop(2, "enqueue", with("content", nil)))
	wantQueue(t, n, 2, 0)
}

func TestQueue_DequeueTakesTaskNotificationsLast(t *testing.T) {
	n := norm(t, qin(1, "enqueue", notice1), qin(2, "enqueue", "mine"), qop(3, "dequeue"))
	wantQueue(t, n, 1, 1)
	// only notifications left: the oldest goes
	n = norm(t, qin(1, "enqueue", notice1), qin(2, "enqueue", notice2), qop(3, "dequeue"))
	wantQueue(t, n, 1, 1)
	if n.queue[0].Text != notice2 {
		t.Fatalf("kept %q, want the newer one", n.queue[0].Text)
	}
}

func TestQueue_DequeueKeepsOtherHarnessTagsInOrder(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "<system-reminder>x</system-reminder>"), qin(2, "enqueue", "mine"), qop(3, "dequeue"))
	wantQueue(t, n, 1, 0, "user:mine")
}

func TestQueueBare_ContentRemoveTakesThePlaceholderBeforeTheClassFallback(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), bare(2), qin(3, "remove", peerMsg))
	wantQueue(t, n, 1, 0, "user:mine")
	// the single queued user message would be the class fallback's pick
	n = norm(t, qin(1, "enqueue", "mine"), bare(2), qin(3, "remove", "something else"))
	wantQueue(t, n, 1, 0, "user:mine")
}

func TestQueueBare_AnExactMatchWinsOverThePlaceholder(t *testing.T) {
	n := norm(t, bare(1), qin(2, "enqueue", "mine"), qin(3, "remove", "mine"))
	wantQueue(t, n, 1, 0)
}

func TestQueueBare_ContentlessRemoveTakesOnlyAPlaceholder(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), bare(2), qop(3, "remove"))
	wantQueue(t, n, 1, 0, "user:mine")
	if got := n.Stats().Skipped["queue:content"]; got != 0 {
		t.Fatalf("queue:content = %d", got)
	}
	n = norm(t, qin(1, "enqueue", "mine"), qin(2, "enqueue", notice1), qop(3, "remove"))
	wantQueue(t, n, 2, 1, "user:mine")
	if got := n.Stats().Skipped["queue:content"]; got != 1 {
		t.Fatalf("queue:content = %d", got)
	}
}

func TestQueueBare_CountsTowardsTheCap(t *testing.T) {
	n := enqueued(t, maxQueueEntries-1)
	feed(t, n, bare(60))
	wantCut(t, n, true, "real rows plus a placeholder")
	if got := n.HiddenQueued(); got != 0 {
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

// Measured (2.1.358): Up gives back the person's message only, one popAll row per message with its exact text; a queued
// peer message (no content) stays and is delivered after the turn.
func TestQueue_PopAllTakesOnlyTheUsersEntries(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), qin(2, "enqueue", notice1), bare(3), qin(4, "popAll", "mine"))
	wantQueue(t, n, 2, 1)
	feed(t, n, qop(5, "dequeue")) // the placeholder first
	wantQueue(t, n, 1, 1)
	feed(t, n, qop(6, "dequeue"))
	wantQueue(t, n, 0, 0)
	n = norm(t, qin(1, "enqueue", "one"), qin(2, "enqueue", peerMsg), qin(3, "enqueue", "two"),
		qin(4, "enqueue", "<system-reminder>x</system-reminder>"), qin(5, "popAll", "one"))
	wantQueue(t, n, 3, 1, "peer:hello", "user:two")
	feed(t, n, qin(6, "popAll", "two"))
	wantQueue(t, n, 2, 1, "peer:hello")
}

func TestQueue_UnmatchedPopAllTakesEveryUserEntry(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "one"), qin(2, "enqueue", "two"), bare(3), qin(4, "enqueue", notice1),
		qin(5, "popAll", "one\ntwo"))
	wantQueue(t, n, 2, 1)
}

func TestQueue_ContentlessPopAllTakesOnlyThePlaceholder(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "mine"), bare(2), bare(3), qop(4, "popAll"))
	wantQueue(t, n, 2, 0, "user:mine")
	feed(t, n, qop(5, "popAll", with("content", []any{"x"})))
	wantQueue(t, n, 1, 0, "user:mine")
	feed(t, n, qop(6, "popAll")) // no placeholder left: nothing goes
	wantQueue(t, n, 1, 0, "user:mine")
}

func TestQueue_PopAllKeepsTheCut(t *testing.T) {
	n := enqueued(t, maxQueueEntries+1)
	feed(t, n, qop(60, "dequeue"), bare(61), qin(62, "popAll", "no such text"))
	wantQueue(t, n, 1, 0)
	wantCut(t, n, true, "popAll")
}

func TestQueueBare_ClearedByAnIdlePromptNotByTheTurnEnd(t *testing.T) {
	n := norm(t, userRow("u0", 0.1, "go"), assistantRow("a0", 0.2, "m", textBlock("working")), bare(1),
		turnDuration("d0", 2, 100))
	wantQueue(t, n, 1, 0)
	feed(t, n, userRow("u1", 3, "typed now"))
	wantQueue(t, n, 0, 0)
}

// An unmatched notice remove always had a notice still queued (33 of 33); peer and user ones never had their own kind
// (5037 of 5037).
func TestQueueBare_AnUnmatchedNoticeRemoveTakesANoticeFirst(t *testing.T) {
	const other = "<task-notification><task-id>other</task-id></task-notification>"
	n := norm(t, qin(1, "enqueue", notice1), bare(2), qin(3, "enqueue", "mine"), qin(4, "remove", other))
	wantQueue(t, n, 2, 0, "user:mine")
	if got := n.Stats().Skipped["queue:remove-fifo"]; got != 1 {
		t.Fatalf("queue:remove-fifo = %d", got)
	}
	feed(t, n, qop(5, "dequeue")) // the placeholder
	wantQueue(t, n, 1, 0, "user:mine")
	feed(t, n, qop(6, "dequeue"))
	wantQueue(t, n, 0, 0)
	// only the oldest notice leaves: not another harness entry, not the placeholder
	n = norm(t, qin(1, "enqueue", "<system-reminder>x</system-reminder>"), bare(2), qin(3, "enqueue", notice1),
		qin(4, "enqueue", notice2), qin(5, "remove", other))
	wantQueue(t, n, 3, 2)
	if n.queue[2].Text != notice2 {
		t.Fatalf("kept %q, want the newer notice", n.queue[2].Text)
	}
	// no notice queued: the placeholder goes
	n = norm(t, qin(1, "enqueue", "<system-reminder>x</system-reminder>"), bare(2), qin(3, "remove", other))
	wantQueue(t, n, 1, 1)
}
