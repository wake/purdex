package conversation

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// A message left in the composer is unknown and may still be sent from the terminal, but only from the fill on: an earlier
// item with the same text is not it.

// stuckSubmit submits "same text" with both clean-ups failing; filled is when the mod filled the composer (unix ms).
func stuckSubmit(t *testing.T, setup func(*tenv)) (te *tenv, filled int64) {
	t.Helper()
	te = newTEnv(t)
	te.fm.onFill = func(promptq.Job) (promptq.Outcome, bool) {
		filled = time.Now().UnixMilli()
		return promptq.Outcome{Status: promptq.Accepted, FilledAt: filled}, true
	}
	te.fm.onClear = func(int) promptq.Outcome { return promptq.Outcome{Status: promptq.Dropped, Reason: "not_ours"} }
	setup(te)
	answer(t, te.submit("c1", "same text"), 409, "refused", "fill", "text_left_in_terminal")
	return te, filled
}

var leftPaths = map[string]func(*tenv){
	"waiting":           func(te *tenv) { te.light.seq = []string{"idle", "waiting"} },
	"stale":             func(te *tenv) { te.mod.tune.now = func() time.Time { return time.Now().Add(1600 * time.Millisecond) } }, // past enterFreshness; the old floor is 400 ms before the fill
	"light_unavailable": func(te *tenv) { te.light.seq = []string{"idle", "!"} },
	"conflict":          func(te *tenv) { te.mod.td.q = failEntering{te.q} },
	"fill_mismatch": func(te *tenv) { // the mod reports no filled_at with it (#4561)
		fill := te.fm.onFill
		te.fm.onFill = func(j promptq.Job) (promptq.Outcome, bool) {
			fill(j)
			return promptq.Outcome{Status: promptq.Unknown, Reason: "fill_mismatch"}, true
		}
	},
}

func TestTypedLeft_OnlyAnItemFromTheFillOnReadsIt(t *testing.T) {
	for name, setup := range leftPaths {
		t.Run(name, func(t *testing.T) {
			te, filled := stuckSubmit(t, setup)
			early := []stageItem{{ID: "old", Text: "same text", At: filled - 1000}, {ID: "near", Text: "same text", At: filled - 100}}
			te.mod.stages.observe(sid, nil, false, early, time.Now())
			assert.Equal(t, stageUnknown, stagesOf(te.mod)["c1"].Stage, "an item before the fill is an earlier message")
			assert.Zero(t, stagesOf(te.mod)["c1"].EnteredAt, "no Enter went out")
			te.mod.stages.observe(sid, nil, false, append(early, stageItem{ID: "new", Text: "same text", At: filled + 300}), time.Now())
			got := stagesOf(te.mod)["c1"]
			assert.Equal(t, stageRead, got.Stage)
			assert.Equal(t, "new", got.ItemID)
		})
	}
}

func TestTypedLeft_OnlyAQueueRowFromTheFillOnClaimsIt(t *testing.T) {
	for name, setup := range leftPaths {
		t.Run(name, func(t *testing.T) {
			te, filled := stuckSubmit(t, setup)
			row := func(at int64) ccnorm.Queued {
				return ccnorm.Queued{Text: "same text", At: at, Source: ccnorm.QueuedUser}
			}
			te.mod.stages.observe(sid, []ccnorm.Queued{row(filled - 1000), row(filled - 100)}, false, nil, time.Now())
			assert.Equal(t, stageUnknown, stagesOf(te.mod)["c1"].Stage)
			te.mod.stages.observe(sid, []ccnorm.Queued{row(filled - 100), row(filled + 300)}, false, nil, time.Now())
			got := stagesOf(te.mod)["c1"]
			assert.Equal(t, stageQueued, got.Stage)
			assert.Equal(t, filled+300, got.QueueAt)
		})
	}
}

// An Enter tmux declined already has its own floor: taking the fill time would move it backwards.
func TestTypedLeft_ADeclinedEnterKeepsItsFloor(t *testing.T) {
	te, _ := stuckSubmit(t, func(te *tenv) { te.keys.errs = []error{tmux.ErrPaneBusy} })
	r := te.mod.stages.sessions[sid].rows["c1"]
	assert.Equal(t, r.textFrom.Add(-stageEnterSlack).UnixMilli(), r.floor())
}

// noteLeft only ever raises the floor of a row that never noted an Enter, and only for the request that owns the id.
func TestStageLedger_NoteLeftNeverLowersOrOverridesAFloor(t *testing.T) {
	var l stageLedger
	t0 := time.UnixMilli(1_000_000)
	floorOf := func(id string) int64 { return l.sessions["s"].rows[id].floor() }
	a := l.claim("s", "a", "x", t0)
	l.noteLeft("s", "a", a, t0.Add(-time.Minute))
	assert.Equal(t, t0.Add(-stageItemBefore).UnixMilli(), floorOf("a"), "an earlier time would move the floor back")
	l.noteLeft("s", "a", a+1, t0.Add(time.Second))
	assert.Equal(t, t0.Add(-stageItemBefore).UnixMilli(), floorOf("a"), "not the owner")
	b := l.claim("s", "b", "x", t0)
	l.noteEnter("s", "b", b, t0)
	l.noteLeft("s", "b", b, t0.Add(time.Second))
	assert.Equal(t, t0.Add(-stageEnterSlack).UnixMilli(), floorOf("b"), "an Enter was noted")
}

// The raised floor is for pairing that row only: the window that forgets used items stays at the base floors, or another
// id with the same text takes an item that already has its message.
func TestStageLedger_ALeftRowDoesNotForgetAnotherRowsUsedItem(t *testing.T) {
	var l stageLedger
	t0 := time.UnixMilli(1_000_000)
	ms := func(d int) time.Time { return t0.Add(time.Duration(d) * time.Millisecond) }
	enter := func(id string, at time.Time) {
		tok := l.claim("s", id, "same text", at)
		l.noteEnter("s", id, tok, at)
		l.setAttempt("s", id, tok, stageEntered, "", "fill", at)
	}
	b := l.claim("s", "b", "same text", ms(-1000))
	enter("a", t0)
	items := []stageItem{{ID: "x", Text: "same text", At: t0.UnixMilli()}}
	l.observe("s", nil, false, items, ms(10))
	require.Equal(t, "x", l.sessions["s"].rows["a"].itemID)
	l.noteLeft("s", "b", b, ms(100))
	l.setAttempt("s", "b", b, stageUnknown, "text_left_in_terminal", "fill", ms(100))
	l.observe("s", nil, false, items, ms(200))
	enter("c", ms(400))
	l.observe("s", nil, false, items, ms(500))
	assert.Equal(t, stageEntered, l.sessions["s"].rows["c"].stage, "x is a's message, and c's own has not appeared")
	assert.Equal(t, stageUnknown, l.sessions["s"].rows["b"].stage)
}

// A queue row with no timestamp cannot be shown to be from the fill on.
func TestTypedLeft_AQueueRowWithNoTimeDoesNotClaimIt(t *testing.T) {
	te, filled := stuckSubmit(t, leftPaths["waiting"])
	row := func(at int64) ccnorm.Queued {
		return ccnorm.Queued{Text: "same text", At: at, Source: ccnorm.QueuedUser}
	}
	te.mod.stages.observe(sid, []ccnorm.Queued{row(0)}, false, nil, time.Now())
	assert.Equal(t, stageUnknown, stagesOf(te.mod)["c1"].Stage)
	te.mod.stages.observe(sid, []ccnorm.Queued{row(0), row(filled + 300)}, false, nil, time.Now())
	got := stagesOf(te.mod)["c1"]
	assert.Equal(t, stageQueued, got.Stage)
	assert.Equal(t, filled+300, got.QueueAt)
}
