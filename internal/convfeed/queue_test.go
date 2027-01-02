package convfeed

import (
	"fmt"
	"testing"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

func queueRow(op, content string) []byte {
	o := obj{"type": "queue-operation", "operation": op, "sessionId": sidA}
	if content != "" {
		o["content"] = content
	}
	return row(o)
}

func TestEntry_QueueOnlyChangeBumpsRevisionAndHeader(t *testing.T) {
	m := newMem(idle(1)...)
	e := NewEntry(sidA)
	refresh(t, e, src(m, "f1", false))
	rev := e.Revision()
	m.Append(queueRow("enqueue", "wait for me"))
	refresh(t, e, src(m, "f1", false))
	if e.Revision() != rev+1 || !e.HeaderChangedSince(rev) {
		t.Fatalf("rev %d (want %d), headerChanged %v", e.Revision(), rev+1, e.HeaderChangedSince(rev))
	}
	if q := e.Header().Queued; len(q) != 1 || q[0].Text != "wait for me" || q[0].Source != "user" {
		t.Fatalf("queued = %+v", q)
	}
	if ch := e.ChangesSince(rev); len(ch) != 0 {
		t.Errorf("a queue row changes no turn, got %+v", ch)
	}
	// a system entry is invisible: no revision bump
	rev = e.Revision()
	m.Append(queueRow("enqueue", "<task-notification>x</task-notification>"))
	refresh(t, e, src(m, "f1", false))
	if e.Revision() != rev {
		t.Fatalf("a system entry bumped the revision to %d", e.Revision())
	}
	m.Append(queueRow("dequeue", "")) // the oldest is "wait for me"
	refresh(t, e, src(m, "f1", false))
	if e.Revision() != rev+1 || len(e.Header().Queued) != 0 {
		t.Fatalf("rev %d queued %+v", e.Revision(), e.Header().Queued)
	}
}

// queue_cut is on the wire, so a change of it alone (rows the header hides) is a header change, both ways.
func TestEntry_QueueCutChangeBumpsRevision(t *testing.T) {
	m := newMem(idle(1)...)
	e := NewEntry(sidA)
	for i := 0; i < ccnorm.MaxQueueEntries-2; i++ {
		m.Append(queueRow("enqueue", fmt.Sprintf("m%d", i)))
	}
	refresh(t, e, src(m, "f1", false))
	const one, two = "<task-notification>1</task-notification>", "<task-notification>2</task-notification>"
	for _, step := range []struct {
		op, content string
		bumps, cut  bool
	}{
		{"enqueue", one, false, false},
		{"enqueue", two, true, true},
		{"remove", two, true, false},
		{"remove", one, false, false},
	} {
		rev := e.Revision()
		m.Append(queueRow(step.op, step.content))
		refresh(t, e, src(m, "f1", false))
		if h := e.Header(); e.HeaderChangedSince(rev) != step.bumps || h.QueueCut != step.cut {
			t.Fatalf("%s %s: bumped %v (want %v), cut %v (want %v)", step.op, step.content, e.HeaderChangedSince(rev), step.bumps, h.QueueCut, step.cut)
		}
	}
}

// A contentless enqueue is neither shown nor counted as hidden.
func TestEntry_ContentlessEnqueueIsHidden(t *testing.T) {
	m := newMem(idle(1)...)
	e := NewEntry(sidA)
	m.Append(queueRow("enqueue", ""))
	refresh(t, e, src(m, "f1", false))
	if h := e.Header(); len(h.Queued) != 0 || h.HiddenQueued != 0 {
		t.Fatalf("queued %+v hidden %d", h.Queued, h.HiddenQueued)
	}
}
