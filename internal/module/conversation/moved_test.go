package conversation

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// splitTranscript puts the first turns of idleTurns(total) where a moved session leaves them, and the rest where it goes on.
func (e *env) splitTranscript(first, total int) {
	e.t.Helper()
	lines := strings.SplitAfter(idleTurns(total), "\n")
	old := e.transcript(strings.Join(lines[:2*first], ""))
	if err := os.Rename(old, old+".superseded-1"); err != nil {
		e.t.Fatal(err)
	}
	p := filepath.Join(e.home, ".claude", "projects", "-work-y", sid+".jsonl")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(strings.Join(lines[2*first:], "")), 0o644); err != nil {
		e.t.Fatal(err)
	}
}

// Every read of a moved conversation sees all of it (#4329): what the endpoints answer is what they answer for one file.
func TestMoved_EndpointsAnswerForTheWholeConversation(t *testing.T) {
	split, whole := searchEnv(t), newEnv(t)
	split.splitTranscript(5, 8)
	whole.transcript(idleTurns(8))
	url := "/api/conversations/claude/" + sid
	for _, q := range []string{"?turns=3", "?turns=3&before=5", "?turns=3&before=2", "?turns=3&around=u1"} {
		a, b := decode(t, split.get(url+q)), decode(t, whole.get(url+q))
		a.Cursor, b.Cursor = "", ""
		aj, _ := json.Marshal(a)
		bj, _ := json.Marshal(b)
		if string(aj) != string(bj) || a.Window.TotalTurns != 8 {
			t.Errorf("%s:\n got %s\nwant %s", q, aj, bj)
		}
	}
	if got := ids(getPrompts(t, split, "")); got != "u7,u6,u5,u4,u3,u2,u1,u0" {
		t.Errorf("prompts %s", got)
	}
	if r := search(t, split, obj{"q": "question 1"}); len(r.Results) != 1 {
		t.Errorf("search: %+v", r)
	}
}

func TestMoved_WhileOpenIsResetThenTheWholeConversation(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(5))
	c := e.connect(e.server(), "?turns=3")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	e.splitTranscript(5, 6)
	c.expect("conversation.reset")
	var snap snapshot
	_ = json.Unmarshal(c.expect("conversation.snapshot").Value, &snap)
	if len(snap.Conversation.Turns) != 3 || snap.Window.TotalTurns != 6 || snap.Window.LastIndex != 5 {
		t.Fatalf("%d turns, window %+v", len(snap.Conversation.Turns), snap.Window)
	}
}

// The dialogue file goes on from the turn it had reached before the move.
func TestMoved_TurnsFromFindsATurnOfBefore(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(5))
	ctx := context.Background()
	before, err := e.mod.TurnsFrom(ctx, "claude", sid, "u3")
	if err != nil || !before.Found || len(before.Turns) != 2 {
		t.Fatalf("%+v, %v", before, err)
	}
	e.splitTranscript(5, 7)
	after, err := e.mod.TurnsFrom(ctx, "claude", sid, "u3")
	if err != nil || !after.Found || len(after.Turns) != 4 || after.Turns[0].Index != 3 {
		t.Fatalf("%+v, %v", after, err)
	}
	a, _ := json.Marshal(before.Turns[0])
	b, _ := json.Marshal(after.Turns[0])
	if string(a) != string(b) {
		t.Fatalf("the turn changed:\nbefore %s\nafter  %s", a, b)
	}
}

// A request that goes away during the lookup leaves nothing half read for the next one.
func TestMoved_AfterACancelledRequestTheNextSeesAll(t *testing.T) {
	e := newEnv(t)
	e.splitTranscript(5, 8)
	ctx, cancel := context.WithCancel(context.Background())
	e.owners.onCall = cancel
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/conversations/claude/"+sid, nil).WithContext(ctx))
	e.owners.onCall = nil
	if s := decode(t, e.get("/api/conversations/claude/"+sid)); s.Window.TotalTurns != 8 {
		t.Fatalf("window %+v", s.Window)
	}
}

// The daemon's stop ends the read of several files: it does not wait for the request.
func TestMoved_StopEndsTheRead(t *testing.T) {
	e := newEnv(t)
	e.splitTranscript(5, 8)
	e.mod.resolver.Lifetime = e.mod.lifetime // as Init wires it
	ctx := context.Background()
	if err := e.mod.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := e.mod.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if w := e.get("/api/conversations/claude/" + sid); w.Code == 200 {
		t.Fatalf("a stopped module read the whole conversation: %d", w.Code)
	}
	if err := e.mod.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer e.mod.Stop(ctx)
	if s := decode(t, e.get("/api/conversations/claude/"+sid)); s.Window.TotalTurns != 8 {
		t.Fatalf("window %+v", s.Window)
	}
}
