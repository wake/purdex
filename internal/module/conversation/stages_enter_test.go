package conversation

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
	"github.com/wake/purdex/internal/tmux"
)

// The floor of the items that may be an id's message is the time of its Enter (spec 2026-12-31-deck-send-lingering P1a).

// enterNoted is what a submit does: claim, note the time before the Enter, then mark entered when the answer is back.
func enterNoted(l *stageLedger, id, text string, enter, answered time.Time) {
	tok := l.claim("s", id, text, enter)
	l.noteEnter("s", id, tok, enter)
	l.setAttempt("s", id, tok, stageEntered, "", "fill", answered)
}

func TestStages_ItemOlderThanItsLateQueueRowReads(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "late row", t0, t0.Add(100*time.Millisecond))
	l.observe("s", []ccnorm.Queued{uq("late row", t0.Add(9*time.Second))}, false, nil, t0.Add(10*time.Second))
	require.Equal(t, stageQueued, stageOf(t, &l, "s", "a").Stage)
	l.observe("s", nil, false, []stageItem{item("u1", "late row", t0.Add(50*time.Millisecond))}, t0.Add(20*time.Second))
	assert.Equal(t, stageRead, stageOf(t, &l, "s", "a").Stage)
}

func TestStages_ItemsMoreThanTheSlackBeforeTheEnterAreNotTaken(t *testing.T) {
	enter := t0.Add(5 * time.Second)
	for _, queued := range []bool{true, false} {
		for _, c := range []struct {
			delta time.Duration
			read  bool
		}{{-501 * time.Millisecond, false}, {-500 * time.Millisecond, true}} {
			var l stageLedger
			enterNoted(&l, "a", "dup", enter, enter)
			if queued {
				l.observe("s", []ccnorm.Queued{uq("dup", enter)}, false, nil, enter.Add(time.Second))
			}
			l.observe("s", nil, false, []stageItem{item("u1", "dup", enter.Add(c.delta))}, enter.Add(2*time.Second))
			assert.Equal(t, c.read, stageOf(t, &l, "s", "a").Stage == stageRead, "queued=%v delta=%v", queued, c.delta)
		}
	}
}

func TestStages_QueueRowOlderThanTheFloorIsNotClaimed(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "dup", t0.Add(5*time.Second), t0.Add(5*time.Second))
	l.observe("s", []ccnorm.Queued{uq("dup", t0.Add(4*time.Second))}, false, nil, t0.Add(6*time.Second))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "a").Stage)
}

func TestStages_LateAnswerDoesNotMoveTheFloor(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "hello", t0, t0.Add(5*time.Second))
	l.observe("s", nil, false, []stageItem{item("u1", "hello", t0.Add(time.Second))}, t0.Add(6*time.Second))
	assert.Equal(t, stageRead, stageOf(t, &l, "s", "a").Stage)
}

func TestStages_WindowFromStartsAtTheFloor(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "x", t0, t0)
	l.observe("s", []ccnorm.Queued{uq("x", t0.Add(9*time.Second))}, false, nil, t0.Add(10*time.Second))
	from, ok := l.windowFrom("s")
	require.True(t, ok)
	assert.Equal(t, ms(t0)-500, from)
}

func TestStages_OnlyTheAttemptOwnerNotesTheEnter(t *testing.T) {
	var l stageLedger
	old := l.claim("s", "a", "x", t0)
	l.claim("s", "a", "x", t0)
	l.noteEnter("s", "a", old, t0.Add(time.Second))
	assert.Zero(t, l.sessions["s"].rows["a"].enterAt)
}

func TestStages_SameTextItemsAreNotTakenAcrossEnters(t *testing.T) {
	// an unclaimed item of an earlier message is not the later one's
	var l stageLedger
	enterNoted(&l, "b", "dup", t0.Add(time.Second), t0.Add(time.Second))
	l.observe("s", nil, false, []stageItem{item("u0", "dup", t0)}, t0.Add(2*time.Second))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "b").Stage)

	// two messages, two items: one each. One item: one read.
	for _, n := range []int{2, 1} {
		var l stageLedger
		enterNoted(&l, "a", "dup", t0, t0)
		enterNoted(&l, "b", "dup", t0.Add(time.Second), t0.Add(time.Second))
		items := []stageItem{item("u1", "dup", t0.Add(100*time.Millisecond)), item("u2", "dup", t0.Add(1100*time.Millisecond))}
		l.observe("s", nil, false, items[:n], t0.Add(2*time.Second))
		read := 0
		for _, id := range []string{"a", "b"} {
			if stageOf(t, &l, "s", id).Stage == stageRead {
				read++
			}
		}
		assert.Equal(t, n, read, "items=%d", n)
	}
}

// Over the HTTP route both paths note the time before the Enter goes out, and take it back when tmux declines the Enter.
func TestTypedStages_EnterTimeIsNotedBeforeTheKeysAndClearedWhenDeclined(t *testing.T) {
	for _, mode := range []string{"fill", "keys"} {
		for _, declined := range []bool{false, true} {
			te := newTEnv(t)
			if mode == "keys" {
				te = keysEnv(t)
			}
			enterAt := func() time.Time {
				te.mod.stages.mu.Lock()
				defer te.mod.stages.mu.Unlock()
				return te.mod.stages.sessions[sid].rows["e1"].enterAt
			}
			var atKeys time.Time
			te.keys.onCall = func(c keyCall) {
				if c.keys[0] == tmux.KeyEnter {
					atKeys = enterAt()
				}
			}
			if declined {
				te.keys.errs = []error{tmux.ErrPaneBusy}
				if mode == "keys" {
					te.keys.errs = []error{nil, tmux.ErrPaneBusy}
				}
			}
			te.submit("e1", "hello")
			assert.False(t, atKeys.IsZero(), "%s declined=%v: noted before the Enter", mode, declined)
			if declined {
				assert.Zero(t, enterAt(), "%s: a declined Enter leaves nothing", mode)
			} else {
				assert.Equal(t, atKeys, enterAt(), mode)
			}
		}
	}
}

// An item stamped just before the Enter is inside the slack, but one stamped after it is the better candidate.
func TestStages_ItemsAfterTheEnterArePreferred(t *testing.T) {
	enter := t0.Add(5 * time.Second)
	before := item("u0", "x", enter.Add(-400*time.Millisecond)) // typed in the terminal, no ledger id
	after := item("u1", "x", enter.Add(5*time.Second))
	for _, queued := range []bool{true, false} {
		for _, c := range []struct {
			items []stageItem
			want  string
		}{{[]stageItem{before, after}, "u1"}, {[]stageItem{before}, "u0"}} {
			var l stageLedger
			enterNoted(&l, "b", "x", enter, enter)
			if queued {
				l.observe("s", []ccnorm.Queued{uq("x", enter.Add(3*time.Second))}, false, nil, enter.Add(4*time.Second))
				require.Equal(t, stageQueued, stageOf(t, &l, "s", "b").Stage)
			}
			l.observe("s", nil, false, c.items, enter.Add(6*time.Second))
			got := stageOf(t, &l, "s", "b")
			assert.Equal(t, stageRead, got.Stage, "queued=%v want=%s", queued, c.want)
			assert.Equal(t, c.want, got.ItemID, "queued=%v", queued)
		}
	}
}

// Taking a declined Enter back must not lower the floor: a used item it would reach may already be forgotten.
func TestStages_DeclinedEnterDoesNotLowerTheFloor(t *testing.T) {
	var l stageLedger
	enter := t0.Add(10 * time.Second)
	tok := l.claim("s", "b", "dup", t0)
	enterNoted(&l, "a", "dup", enter.Add(-1100*time.Millisecond), enter.Add(-1100*time.Millisecond))
	items := []stageItem{item("u1", "dup", enter.Add(-time.Second))}
	l.observe("s", nil, false, items, enter.Add(-900*time.Millisecond))
	require.Equal(t, "u1", stageOf(t, &l, "s", "a").ItemID)

	l.noteEnter("s", "b", tok, enter)
	enterNoted(&l, "c", "other", enter, enter)
	l.observe("s", nil, false, items, enter.Add(100*time.Millisecond))
	l.noteEnter("s", "b", tok, time.Time{})
	l.setAttempt("s", "b", tok, stageUnknown, "text_left_in_terminal", "keys", enter.Add(200*time.Millisecond))
	l.observe("s", nil, false, items, enter.Add(300*time.Millisecond))
	got := stageOf(t, &l, "s", "b")
	assert.Equal(t, stageUnknown, got.Stage)
	assert.Empty(t, got.ItemID)

	// the person presses Enter in the terminal later: still read
	items = append(items, item("u2", "dup", enter.Add(3*time.Second)))
	l.observe("s", nil, false, items, enter.Add(4*time.Second))
	got = stageOf(t, &l, "s", "b")
	assert.Equal(t, stageRead, got.Stage)
	assert.Equal(t, "u2", got.ItemID)
}

// A declined fill fails the id; its resend rebuilds the row, and must not take the item an earlier message already has.
func TestStages_ResendAfterADeclinedEnterTakesItsOwnItem(t *testing.T) {
	var l stageLedger
	enter := t0.Add(10 * time.Second)
	tok := l.claim("s", "b", "dup", t0)
	enterNoted(&l, "a", "dup", enter.Add(-1100*time.Millisecond), enter.Add(-1100*time.Millisecond))
	items := []stageItem{item("u1", "dup", enter.Add(-time.Second))}
	l.observe("s", nil, false, items, enter.Add(-900*time.Millisecond))

	l.noteEnter("s", "b", tok, enter)
	enterNoted(&l, "c", "other", enter, enter)
	l.observe("s", nil, false, items, enter.Add(50*time.Millisecond))
	l.noteEnter("s", "b", tok, time.Time{})
	l.setAttempt("s", "b", tok, stageFailed, "busy", "", enter.Add(100*time.Millisecond))

	again := enter.Add(200 * time.Millisecond)
	enterNoted(&l, "b", "dup", again, again)
	l.observe("s", nil, false, items, again.Add(100*time.Millisecond))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "b").Stage)

	items = append(items, item("u2", "dup", again.Add(time.Second)))
	l.observe("s", nil, false, items, again.Add(2*time.Second))
	assert.Equal(t, "u1", stageOf(t, &l, "s", "a").ItemID)
	assert.Equal(t, "u2", stageOf(t, &l, "s", "b").ItemID)
}

// A declined Enter keeps the row's match window where it was, at the far end too.
func TestStages_DeclinedEnterKeepsTheWindowEnd(t *testing.T) {
	for _, c := range []struct {
		delta time.Duration
		want  string
	}{{31 * time.Second, stageUnknown}, {29 * time.Second, stageRead}} {
		var l stageLedger
		tok := l.claim("s", "a", "x", t0)
		l.noteEnter("s", "a", tok, t0)
		l.noteEnter("s", "a", tok, time.Time{})
		l.setAttempt("s", "a", tok, stageUnknown, "text_left_in_terminal", "keys", t0)
		l.observe("s", nil, false, []stageItem{item("u1", "x", t0.Add(c.delta))}, t0.Add(40*time.Second))
		assert.Equal(t, c.want, stageOf(t, &l, "s", "a").Stage, c.delta)
	}
}

// Clearing with no Enter noted changes nothing.
func TestStages_ClearingAnUnnotedEnterKeepsTheFloor(t *testing.T) {
	var l stageLedger
	tok := l.claim("s", "a", "x", t0)
	l.noteEnter("s", "a", tok, time.Time{})
	assert.Equal(t, t0, l.sessions["s"].rows["a"].textFrom)
}

// A queue row claims an entered id only up to stageEnterRowMax after its Enter: a dialog may have swallowed that Enter,
// and a later row with the same text is then someone else's (#4628).
func TestStages_QueueRowTooLongAfterTheEnterIsNotClaimed(t *testing.T) {
	for _, c := range []struct {
		name  string
		after time.Duration
		want  string
	}{
		{"at the limit", 10 * time.Second, stageQueued},
		{"a millisecond past it", 10*time.Second + time.Millisecond, stageEntered},
	} {
		t.Run(c.name, func(t *testing.T) {
			var l stageLedger
			enterNoted(&l, "a", "dup", t0, t0)
			l.observe("s", []ccnorm.Queued{uq("dup", t0.Add(c.after))}, false, nil, t0.Add(20*time.Second))
			assert.Equal(t, c.want, stageOf(t, &l, "s", "a").Stage)
		})
	}
}

func TestStages_TakingBackATerminalRowLeavesTheSwallowedMessage(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "dup", t0, t0) // the Enter went into a dialog
	typed := []ccnorm.Queued{uq("dup", t0.Add(time.Minute))}
	l.observe("s", typed, false, nil, t0.Add(time.Minute))
	named := l.nameRows("s", typed)
	assert.Equal(t, []string{""}, namedIDs(named))
	l.recallIDs("s", namedIDs(named), t0.Add(time.Minute))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "a").Stage)
}

func TestStages_SameTextRowGoesToTheSendWhoseEnterItFollows(t *testing.T) {
	var l stageLedger
	second := t0.Add(20 * time.Second)
	enterNoted(&l, "a", "dup", t0, t0)
	enterNoted(&l, "b", "dup", second, second)
	l.observe("s", []ccnorm.Queued{uq("dup", second.Add(300*time.Millisecond))}, false, nil, second.Add(time.Second))
	assert.Equal(t, stageEntered, stageOf(t, &l, "s", "a").Stage)
	assert.Equal(t, stageQueued, stageOf(t, &l, "s", "b").Stage)
}

func TestStages_NoLimitWithoutAnEnterTimeOrARowTimeOrOnAQueuedRow(t *testing.T) {
	t.Run("no Enter noted", func(t *testing.T) {
		var l stageLedger
		l.begin("s", "a", "x", t0)
		l.set("s", "a", stageEntered, "", "fill", t0)
		l.observe("s", []ccnorm.Queued{uq("x", t0.Add(time.Minute))}, false, nil, t0.Add(time.Minute))
		assert.Equal(t, stageQueued, stageOf(t, &l, "s", "a").Stage)
	})
	t.Run("row with no time", func(t *testing.T) {
		var l stageLedger
		enterNoted(&l, "a", "x", t0, t0)
		l.observe("s", []ccnorm.Queued{{Text: "x", Source: ccnorm.QueuedUser}}, false, nil, t0.Add(time.Minute))
		assert.Equal(t, stageQueued, stageOf(t, &l, "s", "a").Stage)
	})
	t.Run("already queued", func(t *testing.T) {
		var l stageLedger
		enterNoted(&l, "a", "x", t0, t0)
		row := []ccnorm.Queued{uq("x", t0.Add(time.Second))}
		l.observe("s", row, false, nil, t0.Add(2*time.Second))
		// a claim past the limit cannot be made by observe; set it to see that re-checking does not apply the limit
		l.sessions["s"].rows["a"].claim.at = ms(t0.Add(time.Minute))
		l.observe("s", []ccnorm.Queued{uq("x", t0.Add(time.Minute))}, false, []stageItem{item("u1", "x", t0.Add(time.Second))}, t0.Add(time.Minute))
		assert.Equal(t, stageQueued, stageOf(t, &l, "s", "a").Stage)
	})
}
