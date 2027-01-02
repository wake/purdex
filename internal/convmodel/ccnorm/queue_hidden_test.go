package ccnorm

import "testing"

// K-1b: recall must know the CC queue holds ONLY what the header shows, so the hidden system entries are counted.
func TestQueue_HiddenSystemEntriesAreCounted(t *testing.T) {
	n := norm(t, qin(1, "enqueue", "a"), qin(2, "enqueue", sysMsg), qin(3, "enqueue", peerMsg))
	if got := n.HiddenQueued(); got != 1 {
		t.Fatalf("hidden = %d, want 1", got)
	}
	feed(t, n, qop(4, "dequeue"), qop(5, "dequeue"))
	if got := n.HiddenQueued(); got != 1 {
		t.Fatalf("hidden after dequeues = %d, want the notification still waiting", got)
	}
	feed(t, n, qop(6, "dequeue"))
	if got := n.HiddenQueued(); got != 0 {
		t.Fatalf("hidden after the last dequeue = %d", got)
	}
}

// #4672: Up takes the person's message and leaves the notifications queued.
func TestQueue_NoticesStayQueuedThroughPopAll(t *testing.T) {
	n := norm(t, qin(1, "enqueue", notice1), qin(2, "enqueue", "mine"), qin(3, "enqueue", "<system-reminder>r</system-reminder>"), bare(4))
	if h, c := n.HiddenQueued(), n.QueuedNotices(); h != 2 || c != 1 {
		t.Fatalf("hidden %d notices %d, want 2 and 1", h, c)
	}
	feed(t, n, qin(5, "popAll", "mine"))
	if c, q := n.QueuedNotices(), queuedOf(n); c != 1 || len(q) != 0 {
		t.Fatalf("after popAll: notices %d shown %+v, want 1 and none", c, q)
	}
}
