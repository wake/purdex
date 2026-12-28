package convfeed

import (
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

func messagesFixture() *memFile {
	return newMem(
		userRow("u0", 0, "first question"),
		assistantRow("th", 1, obj{"type": "thinking", "thinking": "hmm"}),
		toolUseRow("tu", 2, "toolu_1", "ls"),
		toolResultRow("tr", 3, "toolu_1", "out"),
		assistantText("a0", 4, "first answer"),
		userRow("u1", 5, "second question"),
		assistantText("a1", 6, "second answer"),
	)
}

func TestMessages_EpochAndOrderAndKinds(t *testing.T) {
	m := messagesFixture()
	e := NewEntry(sidA)
	refresh(t, e, src(m, "f1", false))
	epoch, msgs := e.Messages()
	if want, _, _ := ParseCursor(e.Cursor()); epoch != want {
		t.Fatalf("epoch %q, want %q", epoch, want)
	}
	var ids []string
	for _, x := range msgs {
		ids = append(ids, x.ID)
	}
	if got := strings.Join(ids, ","); got != "u0,a0,u1,a1" {
		t.Fatalf("messages %s: want only user and agent_text, oldest first", got)
	}
	if msgs[0].Agent || !msgs[1].Agent || msgs[0].Text != "first question" || msgs[1].Text != "first answer" {
		t.Fatalf("agent flag or text wrong: %+v", msgs[:2])
	}
}

func TestMessages_TurnAndPosAreStableAcrossAppend(t *testing.T) {
	m := messagesFixture()
	e := NewEntry(sidA)
	refresh(t, e, src(m, "f1", false))
	_, before := e.Messages()
	// a0 is the 4th item (thinking, step) of its turn: Pos counts every item of the turn, not only the messages
	if before[1].Pos != before[0].Pos+3 || before[1].Turn != before[0].Turn {
		t.Fatalf("pos is not the position in the turn's full list: %+v", before[:2])
	}
	if before[2].Turn != before[0].Turn+1 || before[2].Pos != 0 {
		t.Fatalf("second turn: %+v", before[2])
	}
	m.Append(assistantText("a2", 7, "more"))
	refresh(t, e, src(m, "f1", false))
	_, after := e.Messages()
	for i, b := range before {
		if after[i].Turn != b.Turn || after[i].Pos != b.Pos || after[i].ID != b.ID {
			t.Fatalf("message %d moved: %+v -> %+v", i, b, after[i])
		}
	}
	if len(after) != len(before)+1 {
		t.Fatalf("appended message missing: %d", len(after))
	}
}

func TestMessages_FromIsACopy(t *testing.T) {
	m := newMem(userRow("u0", 0, "q"))
	e := NewEntry(sidA)
	refresh(t, e, src(m, "f1", false))
	e.mu.Lock()
	e.conv().Turns[0].Items[0].User.From = &convmodel.From{Kind: "peer", Name: "kenji"}
	e.mu.Unlock()
	_, a := e.Messages()
	a[0].From.Name = "changed"
	_, b := e.Messages()
	if b[0].From.Name != "kenji" {
		t.Fatalf("From is shared with the entry: %q", b[0].From.Name)
	}
}

func TestOwnPrompt(t *testing.T) {
	for s, want := range map[convmodel.Source]bool{
		convmodel.SourceUser: true, convmodel.SourceQueued: true,
		convmodel.SourcePeer: false, convmodel.SourceTask: false, convmodel.SourceScheduled: false,
		convmodel.SourceSlash: false, convmodel.SourceBash: false,
	} {
		if OwnPrompt(s) != want {
			t.Errorf("OwnPrompt(%q) = %v, want %v", s, !want, want)
		}
	}
}
