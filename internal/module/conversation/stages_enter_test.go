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
