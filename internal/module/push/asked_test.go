package push

import (
	"encoding/json"
	"strconv"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// #4634: the mod re-opens a question's row while its native dialog is up; one question is pushed once.

func questionApproval(id, sid, toolUseID string) team.Approval {
	a := askApproval(id, sid, "dev:@1.%2", false)
	a.Payload = json.RawMessage(`{"tool_use_id":"` + toolUseID + `","questions":[{"question":"red or blue?"}]}`)
	return a
}

// Mutation gate: do not look whether the question was pushed -> red.
func TestReask_AReopenedQuestionIsNotPushedAgainAndStillCountsAsAsked(t *testing.T) {
	te, _ := lateEnv(t, false)
	buf := captureLog(t)
	first := questionApproval("q1", "sid-1", "toolu_1")
	te.events.emit("opened", first)
	if n := len(te.settled(t)); n != 1 {
		t.Fatalf("sends = %d, want 1", n)
	}
	te.events.emit("closed", first)
	from := te.mod.asks.Now()
	again := questionApproval("q2", "sid-1", "toolu_1")
	te.events.emit("opened", again)
	te.mustLog(t, buf, "approval q2 kind=hook_ask not pushed: same_question")
	if n := len(te.settled(t)); n != 1 {
		t.Fatalf("sends = %d, want only the first row's", n)
	}
	// its interval is open: the agent's own waiting event is still a duplicate of the push the person got
	if !te.mod.asks.Overlaps("sid-1", "", from, te.mod.asks.Now()) {
		t.Fatal("no open ask interval for the reopened question")
	}
	if te.stateOf("q2") != apPushed {
		t.Fatalf("state = %v, want pushed", te.stateOf("q2"))
	}
}

// At the computer the reopened row still opens the interval (it was pushed before).
func TestReask_AReopenedQuestionAtTheComputerStillCountsAsAsked(t *testing.T) {
	te, pres := lateEnv(t, false)
	first := questionApproval("q1", "sid-1", "toolu_1")
	te.events.emit("opened", first)
	if n := len(te.settled(t)); n != 1 {
		t.Fatalf("sends = %d, want 1", n)
	}
	te.events.emit("closed", first)
	pres.v.Store(true)
	from := te.mod.asks.Now()
	te.events.emit("opened", questionApproval("q2", "sid-1", "toolu_1"))
	if !te.mod.asks.Overlaps("sid-1", "", from, te.mod.asks.Now()) {
		t.Fatal("no open ask interval for the reopened question")
	}
}

func TestReask_OtherQuestionsAreStillPushed(t *testing.T) {
	te, _ := lateEnv(t, false)
	te.events.emit("opened", questionApproval("q1", "sid-1", "toolu_1"))
	te.events.emit("opened", questionApproval("q2", "sid-1", "toolu_2"))
	te.events.emit("opened", questionApproval("q3", "sid-2", "toolu_1"))
	if n := len(te.settled(t)); n != 3 {
		t.Fatalf("sends = %d, want 3", n)
	}
}

// Not pushed the first time (at the computer; or only a terminal-only row so far): the usual rule judges the next row.
func TestReask_AQuestionThatWasNeverPushedCanBePushedLater(t *testing.T) {
	te, pres := lateEnv(t, true)
	first := questionApproval("q1", "sid-1", "toolu_1")
	te.events.emit("opened", first)
	te.events.emit("closed", first)
	te.noApprovalSends(t)
	pres.v.Store(false)
	te.events.emit("opened", questionApproval("q2", "sid-1", "toolu_1"))
	if n := len(te.settled(t)); n != 1 {
		t.Fatalf("sends = %d, want 1", n)
	}
}

func TestReask_ATerminalOnlyRowDoesNotCountAsPushed(t *testing.T) {
	te, _ := lateEnv(t, false)
	ro := questionApproval("q1", "sid-1", "toolu_1")
	ro.Payload = json.RawMessage(`{"terminal_only":true,"tool_use_id":"toolu_1","questions":[{"question":"q"}]}`)
	te.events.emit("opened", ro)
	te.events.emit("closed", ro)
	te.events.emit("opened", questionApproval("q2", "sid-1", "toolu_1"))
	if n := len(te.settled(t)); n != 1 {
		t.Fatalf("sends = %d, want 1", n)
	}
}

func TestReask_TheOldestQuestionIsForgottenAtTheBound(t *testing.T) {
	var q askedQuestions
	ask := func(i int) team.Approval { return questionApproval("x", "sid-1", "toolu_"+strconv.Itoa(i)) }
	for i := 0; i <= maxAskedQuestions; i++ {
		q.add(ask(i))
		q.add(ask(i)) // a repeat takes no second place
	}
	if q.has(ask(0)) {
		t.Fatal("the oldest question was kept past the bound")
	}
	if !q.has(ask(1)) || !q.has(ask(maxAskedQuestions)) {
		t.Fatal("a question within the bound was forgotten")
	}
}
