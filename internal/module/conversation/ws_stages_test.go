package conversation

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// The conversation.stages frame and the snapshot's stages (plan §1.2).

type stagesFrame struct {
	Stages []stageJSON `json:"stages"`
}

func stagesOfFrame(t *testing.T, f wsFrame) []stageJSON {
	t.Helper()
	var v stagesFrame
	require.NoError(t, json.Unmarshal(f.Value, &v), string(f.Value))
	return v.Stages
}

func noFrameWithin(t *testing.T, c *wsClient, d time.Duration) {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(d))
	if _, b, err := c.conn.ReadMessage(); err == nil {
		t.Fatalf("an unexpected frame: %s", b)
	}
}

func TestWSStages_SnapshotCarriesTheLedger(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	now := time.Now()
	e.mod.stages.begin(sid, "a", "x", now)
	e.mod.stages.set(sid, "a", stageEntered, "", "fill", now)
	srv := e.server()
	c := e.connect(srv, "")
	var snap struct {
		Stages []stageJSON `json:"stages"`
	}
	require.NoError(t, json.Unmarshal(c.expect("conversation.snapshot").Value, &snap))
	require.Len(t, snap.Stages, 1)
	assert.Equal(t, "a", snap.Stages[0].ClientMsgID)
	assert.Equal(t, stageEntered, snap.Stages[0].Stage)
	assert.Equal(t, "fill", snap.Stages[0].Mode)
	c.expect("approvals.snapshot")
	noFrameWithin(t, c, 150*time.Millisecond) // the snapshot was the baseline: nothing is replayed
}

func TestWSStages_AStageChangeIsAFrameWithNoTranscriptChange(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	now := time.Now()
	e.mod.stages.begin(sid, "a", "x", now)
	got := stagesOfFrame(t, c.expect("conversation.stages"))
	require.Len(t, got, 1)
	assert.Equal(t, stageReceived, got[0].Stage)
	e.mod.stages.set(sid, "a", stageFailed, "busy", "", now)
	got = stagesOfFrame(t, c.expect("conversation.stages"))
	require.Len(t, got, 1)
	assert.Equal(t, stageFailed, got[0].Stage)
	assert.Equal(t, "busy", got[0].Reason)
}

// The frame leaves before the quiet-stream gate: a stage change must not wait for a transcript write or the next full pass.
func TestWSStages_AFrameLeavesThroughTheQuietGate(t *testing.T) {
	e, _, _ := quietEnv(t, time.Hour)
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	time.Sleep(150 * time.Millisecond) // past the first full pass: the gate is closed now
	e.mod.stages.begin(sid, "a", "x", time.Now())
	got := stagesOfFrame(t, c.expect("conversation.stages"))
	require.Len(t, got, 1)
}

func TestWSStages_AQuietLedgerSendsNothing(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	e.mod.stages.begin(sid, "a", "x", time.Now())
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	noFrameWithin(t, c, 300*time.Millisecond) // 30 polls of 10 ms
}

func TestWSStages_ChangesOfOneTickShareAFrame(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	e.mod.tweak.poll = 150 * time.Millisecond
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	time.Sleep(20 * time.Millisecond) // inside one poll interval
	now := time.Now()
	for _, id := range []string{"a", "b", "c"} {
		e.mod.stages.begin(sid, id, id, now)
	}
	e.mod.stages.set(sid, "a", stageEntered, "", "fill", now)
	got := stagesOfFrame(t, c.expect("conversation.stages"))
	require.Len(t, got, 3)
	byID := map[string]string{}
	for _, g := range got {
		byID[g.ClientMsgID] = g.Stage
	}
	assert.Equal(t, map[string]string{"a": stageEntered, "b": stageReceived, "c": stageReceived}, byID, "one entry per id, its latest stage")
	noFrameWithin(t, c, 200*time.Millisecond)
}

// queued and read come from the transcript: the header's queue row claims the entered id, the dequeue + user row reads it.
func TestWSStages_QueuedAndReadFollowTheTranscript(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	// the transcript's rows are stamped in the test fixtures' epoch (http_test.go at()): the ledger's clock follows it
	now := time.UnixMilli(1791378000000 + 80_000)
	e.mod.tune.now = func() time.Time { return now }
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	e.mod.stages.begin(sid, "a", "wait for it", now)
	e.mod.stages.set(sid, "a", stageEntered, "", "fill", now)
	c.expect("conversation.stages") // received .. entered, coalesced
	appendRows(t, p, queueRow("enqueue", "wait for it"))
	var queued []stageJSON
	for i := 0; i < 4 && len(queued) == 0; i++ {
		if f := c.read(); f.Type == "conversation.stages" {
			queued = stagesOfFrame(t, f)
		}
	}
	require.Len(t, queued, 1)
	assert.Equal(t, stageQueued, queued[0].Stage)
	// send now: a dequeue row, then the message as a real user row
	appendRows(t, p, queueRow("dequeue", ""), userRow("u7", 90, "wait for it"))
	var read []stageJSON
	for i := 0; i < 6 && len(read) == 0; i++ {
		if f := c.read(); f.Type == "conversation.stages" {
			read = stagesOfFrame(t, f)
		}
	}
	require.Len(t, read, 1)
	assert.Equal(t, stageRead, read[0].Stage)
}

func TestWSStages_AReconnectSeesWhereTheMessagesAre(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	now := time.Now()
	e.mod.stages.begin(sid, "a", "x", now)
	e.mod.stages.set(sid, "a", stageFailed, "generation", "", now)
	srv := e.server()
	for i := 0; i < 2; i++ { // twice: the second connection gets the same picture, and no delta of its own
		c := e.connect(srv, "")
		var snap struct {
			Stages []stageJSON `json:"stages"`
		}
		require.NoError(t, json.Unmarshal(c.expect("conversation.snapshot").Value, &snap))
		require.Len(t, snap.Stages, 1)
		assert.Equal(t, stageFailed, snap.Stages[0].Stage)
		c.expect("approvals.snapshot")
		noFrameWithin(t, c, 100*time.Millisecond)
	}
}

// Status is what announces conversations.stages.v1 (core.moduleReady): ready from Init, and not any more once Stop begins.
func TestModule_StatusReadyEndsWithStop(t *testing.T) {
	m := New()
	assert.Equal(t, false, m.Status()["ready"])
	m.ready.Store(true) // what a successful Init does
	assert.Equal(t, true, m.Status()["ready"])
	require.NoError(t, m.Stop(t.Context()))
	assert.Equal(t, false, m.Status()["ready"])
}

// The observer reads only the user items from the window on (UserItems(minAt)), not the whole history.
func TestWSStages_UserItemsAreFilteredByTime(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	appendRows(t, p, userRow("u-old", 100, "older"), userRow("u-new", 200, "newer"))
	entry, release, err := e.mod.cache.Acquire(t.Context(), sid)
	require.NoError(t, err)
	defer release()
	require.NoError(t, entry.Exclusive(t.Context(), func() error { return e.mod.refresh(t.Context(), e.mod.claude(), entry, sid) }))
	base := int64(1791378000000)
	all := entry.UserItems(0)
	late := entry.UserItems(base + 150_000)
	require.GreaterOrEqual(t, len(all), 2)
	require.Len(t, late, 1)
	assert.Equal(t, "newer", late[0].Text)
}

// An id that enters while the observer is between reading and comparing is not covered by that look: the next one happens even
// though the transcript did not change (codex critic on #3421).
func TestWSStages_AnIdThatEntersMidLookIsLookedAtNext(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	entry, release, err := e.mod.cache.Acquire(t.Context(), sid)
	require.NoError(t, err)
	defer release()
	require.NoError(t, entry.Exclusive(t.Context(), func() error { return e.mod.refresh(t.Context(), e.mod.claude(), entry, sid) }))
	now := time.Now()
	e.mod.stages.begin(sid, "first", "x", now)
	e.mod.stages.set(sid, "first", stageEntered, "", "fill", now)
	e.mod.afterStageRead = func() {
		e.mod.afterStageRead = nil
		e.mod.stages.begin(sid, "late", "y", now)
		e.mod.stages.set(sid, "late", stageEntered, "", "fill", now)
	}
	e.mod.observeStages(sid, entry)
	assert.False(t, e.mod.stages.seenAlready(sid, entry.Cursor()), "the late id was not part of that look")
	e.mod.observeStages(sid, entry)
	assert.True(t, e.mod.stages.seenAlready(sid, entry.Cursor()), "a quiet look settles")
}

// A cursor resume says which ids the ledger still holds: the increments cannot tell the App that one was deleted.
func TestWSStages_ACursorResumeSendsTheWholeLedger(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	now := time.Now()
	e.mod.stages.begin(sid, "gone", "old", now.Add(-2*time.Hour))
	e.mod.stages.begin(sid, "a", "x", now)
	snap := decode(t, e.get("/api/conversations/claude/"+sid))
	c := e.connect(e.server(), "?after="+snap.Cursor)
	c.expect("conversation.changes")
	var v struct {
		Full   bool        `json:"full"`
		Stages []stageJSON `json:"stages"`
	}
	f := c.expect("conversation.stages")
	require.NoError(t, json.Unmarshal(f.Value, &v))
	assert.True(t, v.Full, string(f.Value))
	require.Len(t, v.Stages, 1)
	assert.Equal(t, "a", v.Stages[0].ClientMsgID)
	c.expect("approvals.snapshot")
	c.expect("conversation.capabilities")     // a resume has no table: the first tick pushes it
	noFrameWithin(t, c, 150*time.Millisecond) // the whole ledger was the baseline
}

func TestWSStages_AResumeWithAnEmptyLedgerSendsAnEmptyWhole(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	snap := decode(t, e.get("/api/conversations/claude/"+sid))
	c := e.connect(e.server(), "?after="+snap.Cursor)
	c.expect("conversation.changes")
	assert.JSONEq(t, `{"full":true,"stages":[]}`, string(c.expect("conversation.stages").Value))
	c.expect("approvals.snapshot")
	c.expect("conversation.capabilities") // a resume has no table: the first tick pushes it
	e.mod.stages.begin(sid, "a", "x", time.Now())
	f := c.expect("conversation.stages")
	require.Len(t, stagesOfFrame(t, f), 1)
	assert.NotContains(t, string(f.Value), `"full"`, "a later frame is a delta")
}

// The seq is read before the ledger: a change that lands between the two is sent again, never lost.
func TestWSStages_AChangeWhileTheWholeLedgerIsReadIsSentAgain(t *testing.T) {
	e, _ := wsEnv(t)
	now, once := time.Now(), false
	e.mod.tune.now = func() time.Time {
		if !once {
			once = true
			e.mod.stages.begin(sid, "mid", "x", now)
		}
		return now
	}
	c := &wsConn{m: e.mod, p: e.mod.claude(), sid: sid, out: make(chan outFrame, 4)}
	require.True(t, c.sendAllStages())
	require.True(t, c.pushStages())
	assert.Len(t, c.out, 2)
}

// queue_cut is the feed's answer where a queue is shown; while the owner lookup fails it is always set.
func TestHeader_QueueCut(t *testing.T) {
	for _, c := range []struct {
		name          string
		cut, live     bool
		status        string
		shown, hidden int
		want          bool
	}{
		{"cut", true, true, "running", 0, 0, true},
		{"not cut", false, true, "running", 1, 1, false},
		{"not live", true, false, "running", 1, 0, false},
		{"ended", true, false, "ended", 1, 1, false},
		{"ended while live", true, true, "ended", 1, 0, false},
		{"unknown, cut", true, false, "unknown", 0, 0, true},
		{"unknown, a row to show", false, false, "unknown", 1, 0, true},
		{"unknown, only hidden rows", false, false, "unknown", 0, 1, true},
		{"unknown, nothing queued", false, false, "unknown", 0, 0, true},
	} {
		h := headerOf(convfeed.Header{Live: c.live, Status: c.status, QueueCut: c.cut, Queued: make([]convmodel.Queued, c.shown), HiddenQueued: c.hidden})
		b, err := json.Marshal(h)
		require.NoError(t, err)
		assert.Equal(t, c.want, strings.Contains(string(b), `"queue_cut":true`), c.name)
		assert.Equal(t, c.want, strings.Contains(string(b), "queue_cut"), c.name+": omitted when false")
		if !c.live {
			assert.Empty(t, h.Queued, c.name)
		}
	}
}

// The rows leave the header when the lookup fails, but they may still be queued.
func TestWS_AFailedOwnerLookupSaysTheQueueIsCut(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	appendRows(t, p, queueRow("enqueue", "wait"))
	c := e.connect(e.server(), "")
	var v struct {
		Header headerJSON `json:"header"`
	}
	require.NoError(t, json.Unmarshal(c.expect("conversation.snapshot").Value, &v))
	require.Len(t, v.Header.Queued, 1)
	require.False(t, v.Header.QueueCut)
	c.expect("approvals.snapshot")
	e.owners.mu.Lock()
	e.owners.err = errors.New("tmux unreachable")
	e.owners.mu.Unlock()
	v.Header = headerJSON{}
	// the header rides a changes or a header frame; the capabilities of the lost pane come too
	for v.Header.Status != "unknown" {
		require.NoError(t, json.Unmarshal(c.read().Value, &v))
	}
	assert.Empty(t, v.Header.Queued)
	assert.True(t, v.Header.QueueCut)
	e.owners.mu.Lock()
	e.owners.err = nil
	e.owners.mu.Unlock()
	for v.Header.Status != "running" {
		v.Header = headerJSON{}
		require.NoError(t, json.Unmarshal(c.read().Value, &v))
	}
	assert.Len(t, v.Header.Queued, 1)
	assert.False(t, v.Header.QueueCut)
}

// A connected client hears of a cut that only hidden rows caused: nothing it can see changed.
func TestWS_HiddenRowsCrossingTheCapAreAHeaderFrame(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	c := e.connect(e.server(), "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	var shown []string
	for i := 0; i < ccnorm.MaxQueueEntries-1; i++ {
		shown = append(shown, queueRow("enqueue", fmt.Sprintf("m%d", i)))
	}
	appendRows(t, p, shown...)
	var v struct {
		Header headerJSON `json:"header"`
	}
	for len(v.Header.Queued) < len(shown) {
		require.NoError(t, json.Unmarshal(c.expect("conversation.header").Value, &v))
	}
	require.False(t, v.Header.QueueCut)
	appendRows(t, p, queueRow("enqueue", "<task-notification>x</task-notification>"))
	require.NoError(t, json.Unmarshal(c.expect("conversation.header").Value, &v))
	assert.True(t, v.Header.QueueCut)
}
