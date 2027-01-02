package conversation

import (
	"encoding/json"
	"fmt"
	"strings"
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
	assert.Equal(t, []recalledRow{{At: rowC.At, Text: "c", ClientMsgID: "c"}}, named)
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
	assert.Equal(t, []recalledRow{{At: row.At, Text: "dup", ClientMsgID: "a"}, {At: row.At, Text: "dup", ClientMsgID: "b"}, {At: row.At, Text: "dup"},
		{At: ms(t0), Text: "typed in the terminal"}, {At: ms(t0.Add(3 * time.Second)), Text: "dup"}}, named)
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

// observe pairs by words (normText), so the App's `a\nb`, kept by a dialog, claims the terminal's `a b`. The recall names by the
// text itself: only trailing whitespace is ignored, as Up pops it.
func TestStages_NameRowsComparesTheTextItself(t *testing.T) {
	var l stageLedger
	enteredAt(&l, "a", "a\nb", t0)
	enteredAt(&l, "t", "kept  \n", t0)
	queue := []ccnorm.Queued{uq("a b", t0.Add(time.Second)), uq("kept", t0.Add(time.Second))}
	l.observe("s", queue, false, nil, t0.Add(2*time.Second))
	require.Equal(t, "queued", stageOf(t, &l, "s", "a").Stage, "the premise: observe took the row")
	assert.Equal(t, []recalledRow{{At: queue[0].At, Text: "a b"}, {At: queue[1].At, Text: "kept", ClientMsgID: "t"}}, l.nameRows("s", queue))
}

// A look that found the queue empty while lossy is cached by its revision; ending lossy must let the same revision be judged again,
// also when the recall named no id.
// A row under the header's cap is the whole message: an id whose text only begins like it (a long run of spaces, then more)
// neither claims it nor is taken back with it.
func TestStages_ARowUnderTheCapIsNotTheCutFormOfALongerText(t *testing.T) {
	var l stageLedger
	enteredAt(&l, "long", "x"+strings.Repeat(" ", ccnorm.MaxQueuedText)+"Y", t0)
	queue := []ccnorm.Queued{uq("x", t0.Add(time.Second))}
	l.observe("s", queue, false, nil, t0.Add(2*time.Second))
	got := stageOf(t, &l, "s", "long")
	assert.Equal(t, stageEntered, got.Stage)
	assert.Zero(t, got.QueueAt)
	named := l.nameRows("s", queue)
	assert.Equal(t, []string{""}, namedIDs(named))
	l.recallIDs("s", namedIDs(named), t0.Add(3*time.Second))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "long").Stage)
}

// A row at the cap was cut, so it is compared with the cut form; nameRows still wants the whole text.
func TestStages_ARowAtTheCapIsClaimedByItsCutForm(t *testing.T) {
	var l stageLedger
	text := "x" + strings.Repeat(" ", ccnorm.MaxQueuedText) + "Y"
	enteredAt(&l, "long", text, t0)
	row := uq(ccnorm.ShownQueued(text), t0.Add(time.Second))
	l.observe("s", []ccnorm.Queued{row}, false, nil, t0.Add(2*time.Second))
	require.Equal(t, stageQueued, stageOf(t, &l, "s", "long").Stage)
	l.observe("s", []ccnorm.Queued{row}, false, nil, t0.Add(3*time.Second))
	require.Equal(t, stageQueued, stageOf(t, &l, "s", "long").Stage)
	assert.Equal(t, []string{""}, namedIDs(l.nameRows("s", []ccnorm.Queued{uq("x", t0.Add(time.Second))})))
}

func TestStages_ARowUnderTheCapStillPairsByWords(t *testing.T) {
	for name, c := range map[string]struct{ sent, row string }{
		"plain":               {"hello there", "hello there"},
		"trailing on the id":  {"hello there  \n", "hello there"},
		"trailing on the row": {"hello there", "hello there \n"},
	} {
		t.Run(name, func(t *testing.T) {
			var l stageLedger
			enteredAt(&l, "a", c.sent, t0)
			l.observe("s", []ccnorm.Queued{uq(c.row, t0.Add(time.Second))}, false, nil, t0.Add(2*time.Second))
			assert.Equal(t, stageQueued, stageOf(t, &l, "s", "a").Stage)
		})
	}
}

func TestStages_RecallThatEndsLossyIsLookedAtAgain(t *testing.T) {
	re := newRecallEnv(t)
	base := time.UnixMilli(1791378000000)
	re.mod.tune.now = func() time.Time { return base.Add(time.Minute) }
	l := &re.mod.stages
	stageNow := func() string { // not stagesOf: it sweeps by the real clock, months after base
		all, _ := l.snapshot(sid, base.Add(time.Minute))
		require.Len(t, all, 1)
		return all[0].Stage
	}
	l.begin(sid, "a", "question 0", base)
	l.set(sid, "a", stageEntered, "", "fill", base)
	l.observe(sid, []ccnorm.Queued{uq("question 0", base)}, false, nil, base)
	l.observe(sid, []ccnorm.Queued{uq("other", base)}, true, nil, base)
	_, _, ok := re.mod.queuedNow(t.Context(), sid)
	require.True(t, ok)
	entry, release, err := re.mod.cache.Acquire(t.Context(), sid)
	require.NoError(t, err)
	defer release()
	re.mod.observeStages(sid, entry)
	require.Equal(t, stageQueued, stageNow())
	require.True(t, l.seenAlready(sid, entry.Cursor()))
	l.recallIDs(sid, nil, base.Add(time.Minute))
	re.mod.observeStages(sid, entry)
	assert.Equal(t, stageRead, stageNow())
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
	assert.Equal(t, []string{"mine", "theirs"}, []string{(*got)[0].Text, (*got)[1].Text})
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

// The take-back ended lossy, but until Claude Code writes the popAll rows a follower still sees the full queue of before it (#4629):
// that look must not set lossy again, or an id that had left the queue earlier stays queued for 30 minutes.
func TestStages_ALookAtTheOldFullQueueAfterARecallIsNotLossy(t *testing.T) {
	base := time.UnixMilli(1791378000000)
	now := base.Add(time.Minute)
	queueOf := func(t *testing.T, n int) (*recallEnv, func() string) {
		var rows, texts []string
		for i := range n {
			texts = append(texts, fmt.Sprintf("q%d", i))
			rows = append(rows, queueRowAt("enqueue", texts[i], float64(100+i)))
		}
		re := newRecallEnv(t, rows...)
		now = base.Add(time.Minute)
		re.tune(func(tn *typedTuning) { tn.now = func() time.Time { return now } })
		l := &re.mod.stages
		l.begin(sid, "a", "question 0", base)
		l.set(sid, "a", stageEntered, "", "fill", base)
		l.observe(sid, []ccnorm.Queued{uq("question 0", base)}, false, nil, base) // queued, then read: its row is not among these
		re.popped = strings.Join(texts, "\n")
		return re, func() string {
			all, _ := l.snapshot(sid, now)
			require.Len(t, all, 1)
			return all[0].Stage
		}
	}
	look := func(t *testing.T, re *recallEnv) {
		_, _, ok := re.mod.queuedNow(t.Context(), sid) // the transcript is read again
		require.True(t, ok)
		entry, release, err := re.mod.cache.Acquire(t.Context(), sid)
		require.NoError(t, err)
		defer release()
		re.mod.observeStages(sid, entry)
	}

	t.Run("the id that left earlier is settled", func(t *testing.T) {
		re, stage := queueOf(t, ccnorm.MaxQueueEntries)
		look(t, re)
		require.Equal(t, stageQueued, stage(), "the premise: a full queue proves nothing")
		re.ok(t, re.recall("rc"), re.popped)
		look(t, re)
		assert.Equal(t, stageRead, stage())
	})

	for name, content := range map[string]string{"a message": "new", "a notice": noticeText} {
		t.Run(name+" queued since pushed a row out", func(t *testing.T) {
			re, stage := queueOf(t, ccnorm.MaxQueueEntries)
			re.ok(t, re.recall("rc"), re.popped)
			appendRows(t, re.path, queueRowAt("enqueue", content, 200))
			look(t, re)
			assert.Equal(t, stageQueued, stage())
		})
	}

	t.Run("a notice queued since filled it", func(t *testing.T) {
		re, stage := queueOf(t, ccnorm.MaxQueueEntries-1)
		re.mod.stages.observe(sid, []ccnorm.Queued{uq("other", base)}, true, nil, now) // lossy, so that the recall's own look settles nothing
		re.ok(t, re.recall("rc"), re.popped)
		appendRows(t, re.path, queueRowAt("enqueue", noticeText, 200))
		look(t, re)
		assert.Equal(t, stageQueued, stage())
	})

	t.Run("a queue still full when the recall is long past may be missing rows", func(t *testing.T) {
		re, stage := queueOf(t, ccnorm.MaxQueueEntries)
		re.ok(t, re.recall("rc"), re.popped)
		now = now.Add(recallTakenTTL)
		look(t, re)
		assert.Equal(t, stageQueued, stage())
	})
}
