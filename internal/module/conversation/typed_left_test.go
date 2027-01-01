package conversation

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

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
