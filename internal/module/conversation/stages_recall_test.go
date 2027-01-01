package conversation

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
	"github.com/wake/purdex/internal/tmux"
)

// A recall names what it took (#4523, #4553; docs/specs/2027-01-01-deck-person-text-spec.md B).

func enteredAt(l *stageLedger, id, text string, at time.Time) {
	l.begin("s", id, text, at)
	l.set("s", id, "entered", "", "fill", at)
}

func namedIDs(rows []recalledRow) []string {
	var ids []string
	for _, r := range rows {
		ids = append(ids, r.ClientMsgID)
	}
	return ids
}

// A's row has left the queue but the ledger still says queued: a recall that brings back only C must leave A to its item.
func TestStages_RecallMarksOnlyTheRowsThatCameBack(t *testing.T) {
	var l stageLedger
	enteredAt(&l, "a", "same", t0)
	enteredAt(&l, "c", "c", t0.Add(100*time.Millisecond))
	rowC := uq("c", t0.Add(2*time.Second))
	l.observe("s", []ccnorm.Queued{uq("same", t0.Add(time.Second)), rowC}, false, nil, t0.Add(3*time.Second))
	enteredAt(&l, "b", "same", t0.Add(4*time.Second)) // the same text again, never queued
	l.observe("s", []ccnorm.Queued{rowC}, false, nil, t0.Add(5*time.Second))
	require.Equal(t, "queued", stageOf(t, &l, "s", "a").Stage)
	named := l.nameRows("s", []ccnorm.Queued{rowC})
	l.recallIDs("s", namedIDs(named), t0.Add(6*time.Second))
	assert.Equal(t, []recalledRow{{At: rowC.At, ClientMsgID: "c"}}, named)
	assert.Equal(t, "recalled", stageOf(t, &l, "s", "c").Stage)
	assert.Equal(t, "queued", stageOf(t, &l, "s", "a").Stage, "its row was not among those that came back")
	l.observe("s", nil, false, []stageItem{item("u1", "same", t0.Add(4500*time.Millisecond))}, t0.Add(7*time.Second))
	assert.Equal(t, "read", stageOf(t, &l, "s", "a").Stage)
	assert.Equal(t, "entered", stageOf(t, &l, "s", "b").Stage, "A's item does not settle B")
}

// One id per row and one row per id: two rows of one (at, text) get the two ids, a third gets none.
func TestStages_NameRowsIsOneToOne(t *testing.T) {
	var l stageLedger
	enteredAt(&l, "a", "dup", t0)
	enteredAt(&l, "b", "dup", t0)
	row := uq("dup", t0.Add(time.Second))
	l.observe("s", []ccnorm.Queued{row, row}, false, nil, t0.Add(2*time.Second))
	named := l.nameRows("s", []ccnorm.Queued{row, row, row, uq("typed in the terminal", t0), uq("dup", t0.Add(3*time.Second))})
	assert.Equal(t, []recalledRow{{At: row.At, ClientMsgID: "a"}, {At: row.At, ClientMsgID: "b"}, {At: row.At}, {At: ms(t0)}, {At: ms(t0.Add(3 * time.Second))}}, named)
	assert.Equal(t, "queued", stageOf(t, &l, "s", "a").Stage, "naming marks nothing")
}

// A recall that emptied the queue ends the lossy state: a queued id it did not name can be settled by its item.
func TestStages_RecallEndsLossy(t *testing.T) {
	var l stageLedger
	enteredAt(&l, "a", "same", t0)
	l.observe("s", []ccnorm.Queued{uq("same", t0.Add(time.Second))}, false, nil, t0.Add(2*time.Second))
	l.observe("s", []ccnorm.Queued{uq("other", t0)}, true, nil, t0.Add(3*time.Second))
	l.recallIDs("s", nil, t0.Add(4*time.Second))
	assert.Equal(t, "queued", stageOf(t, &l, "s", "a").Stage)
	l.observe("s", nil, false, []stageItem{item("u1", "same", t0.Add(3*time.Second))}, t0.Add(5*time.Second))
	assert.Equal(t, "read", stageOf(t, &l, "s", "a").Stage)
}

// recalledOf is the answer's `recalled`, nil when the field is absent.
func recalledOf(t *testing.T, body []byte) *[]recalledRow {
	t.Helper()
	var a struct {
		Recalled *[]recalledRow `json:"recalled"`
	}
	require.NoError(t, json.Unmarshal(body, &a))
	return a.Recalled
}

func sendEntered(re *recallEnv, id, text string) {
	now := time.Now()
	re.mod.stages.begin(sid, id, text, now)
	re.mod.stages.set(sid, id, stageEntered, "", "fill", now)
}

// The id only just entered the queue: no connection has looked yet, the recall looks before Up. The terminal's row has no id.
func TestRecall_AnswerNamesWhatCameBackAndReplaysTheSame(t *testing.T) {
	re := newRecallEnv(t, queueRow("enqueue", "mine"), queueRow("enqueue", "theirs"))
	sendEntered(re, "a", "mine")
	shown := queuedFor(t, re.mod)
	re.popped = "mine\ntheirs"
	w := re.recall("rc")
	re.ok(t, w, "mine\ntheirs")
	got := recalledOf(t, w.Body.Bytes())
	require.NotNil(t, got)
	require.Len(t, *got, 2)
	assert.Equal(t, []string{"a", ""}, namedIDs(*got))
	assert.Equal(t, []int64{shown[0].At, shown[1].At}, []int64{(*got)[0].At, (*got)[1].At})
	assert.Equal(t, stageRecalled, stagesOf(re.mod)["a"].Stage)
	assert.JSONEq(t, w.Body.String(), re.recall("rc").Body.String())
}

// After a daemon restart the ledger is empty: the rows are still listed, without ids.
func TestRecall_EmptyLedgerAnswersRowsWithoutIDs(t *testing.T) {
	re := newRecallEnv(t, queueRow("enqueue", "a"))
	re.popped = "a"
	got := recalledOf(t, re.recall("rc").Body.Bytes())
	require.NotNil(t, got)
	require.Len(t, *got, 1)
	assert.Empty(t, (*got)[0].ClientMsgID)
}

// Another connection's look in the middle of the recall (after Up) changes nothing about the answer.
func TestRecall_ALookDuringTheRecallIsHarmless(t *testing.T) {
	re := newRecallEnv(t, queueRow("enqueue", "a"))
	sendEntered(re, "a", "a")
	re.popped = "a"
	re.keys.onCall = func(c keyCall) {
		if len(c.keys) == 1 && c.keys[0] == tmux.KeyUp {
			re.comp.set(re.popped)
			entry, release, err := re.mod.cache.Acquire(t.Context(), sid)
			require.NoError(t, err)
			defer release()
			re.mod.observeStages(sid, entry)
		}
	}
	got := recalledOf(t, re.recall("rc").Body.Bytes())
	require.NotNil(t, got)
	assert.Equal(t, []string{"a"}, namedIDs(*got))
	assert.Equal(t, stageRecalled, stagesOf(re.mod)["a"].Stage)
}

func TestRecall_RefusedAndUnknownAnswersNameNothing(t *testing.T) {
	for name, c := range map[string]struct {
		input, popped string
		status        int
	}{
		"refused before Up": {input: "draft", status: 409},
		"mismatch after Up": {popped: "history", status: 409},
		"unknown":           {status: 200},
	} {
		t.Run(name, func(t *testing.T) {
			re := newRecallEnv(t, queueRow("enqueue", "a"))
			re.tune(func(t *typedTuning) { t.recallSettle, t.recallReadBudget = 10*time.Millisecond, 30*time.Millisecond })
			sendEntered(re, "a", "a")
			re.comp.set(c.input)
			re.popped = c.popped
			w := re.recall("rc")
			assert.Equal(t, c.status, w.Code)
			assert.Nil(t, recalledOf(t, w.Body.Bytes()))
			assert.NotEqual(t, stageRecalled, stagesOf(re.mod)["a"].Stage)
		})
	}
}
