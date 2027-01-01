package conversation

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// The entered_at, queue_at and item_id of a stage (spec 2026-12-31-deck-send-lingering P1a).

// wireOf is the id's stage as the snapshot sends it, and checks the frame path (since) says the same.
func wireOf(t *testing.T, l *stageLedger, id string) map[string]any {
	t.Helper()
	snap, _ := l.snapshot("s", t0)
	frame, _ := l.since("s", 0, t0)
	assert.ElementsMatch(t, snap, frame, "snapshot and frame")
	for _, s := range snap {
		if s.ClientMsgID != id {
			continue
		}
		b, err := json.Marshal(s)
		require.NoError(t, err)
		var m map[string]any
		require.NoError(t, json.Unmarshal(b, &m))
		delete(m, "at")
		delete(m, "client_msg_id")
		delete(m, "mode")
		return m
	}
	t.Fatalf("no stage for %q", id)
	return nil
}

func TestStages_WireFieldsThroughTheQueue(t *testing.T) {
	var l stageLedger
	tok := l.claim("s", "a", "x", t0)
	assert.Equal(t, map[string]any{"stage": stageReceived}, wireOf(t, &l, "a"))
	l.noteEnter("s", "a", tok, t0)
	l.setAttempt("s", "a", tok, stageEntered, "", "fill", t0.Add(time.Second))
	entered := float64(ms(t0))
	assert.Equal(t, map[string]any{"stage": stageEntered, "entered_at": entered}, wireOf(t, &l, "a"))
	queueAt := t0.Add(2 * time.Second)
	l.observe("s", []ccnorm.Queued{uq("x", queueAt)}, false, nil, t0.Add(3*time.Second))
	assert.Equal(t, map[string]any{"stage": stageQueued, "entered_at": entered, "queue_at": float64(ms(queueAt))}, wireOf(t, &l, "a"))
	l.observe("s", nil, false, []stageItem{item("u1", "x", t0.Add(4*time.Second))}, t0.Add(5*time.Second))
	assert.Equal(t, map[string]any{"stage": stageRead, "entered_at": entered, "queue_at": float64(ms(queueAt)), "item_id": "u1"}, wireOf(t, &l, "a"))
}

func TestStages_WireFieldsOfAnIdThatNeverQueued(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "x", t0, t0)
	l.observe("s", nil, false, []stageItem{item("u1", "x", t0)}, t0.Add(time.Second))
	assert.Equal(t, map[string]any{"stage": stageRead, "entered_at": float64(ms(t0)), "item_id": "u1"}, wireOf(t, &l, "a"))
}

func TestStages_ARecalledIdNamesNoQueueRow(t *testing.T) {
	var l stageLedger
	enterNoted(&l, "a", "x", t0, t0)
	l.observe("s", []ccnorm.Queued{uq("x", t0)}, false, nil, t0.Add(time.Second))
	l.recallIDs("s", []string{"a"}, t0.Add(2*time.Second))
	assert.Equal(t, map[string]any{"stage": stageRecalled, "entered_at": float64(ms(t0))}, wireOf(t, &l, "a"))
}

// The item_id is the id the App sees on that item in the conversation's own frames.
func TestWSStages_ItemIDIsTheFramesItem(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1}}
	now := time.UnixMilli(1791378000000 + 80_000)
	e.mod.tune.now = func() time.Time { return now }
	c := e.connect(e.server(), "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	tok := e.mod.stages.claim(sid, "a", "wait for it", now)
	e.mod.stages.noteEnter(sid, "a", tok, now)
	e.mod.stages.setAttempt(sid, "a", tok, stageEntered, "", "fill", now)
	appendRows(t, p, userRow("u7", 90, "wait for it"))
	var itemIDs []string
	var read stageJSON
	for i := 0; i < 8 && (read.Stage != stageRead || len(itemIDs) == 0); i++ {
		switch f := c.read(); f.Type {
		case "conversation.stages":
			for _, s := range stagesOfFrame(t, f) {
				read = s
			}
		case "conversation.changes":
			var v any
			require.NoError(t, json.Unmarshal(f.Value, &v))
			itemIDs = append(itemIDs, idsWithText(v, "wait for it")...)
		}
	}
	require.Equal(t, stageRead, read.Stage)
	require.NotEmpty(t, itemIDs)
	assert.Equal(t, itemIDs[0], read.ItemID)
}

// idsWithText is the id of every object under v whose text is text.
func idsWithText(v any, text string) (ids []string) {
	switch x := v.(type) {
	case map[string]any:
		if id, ok := x["id"].(string); ok && x["text"] == text {
			ids = append(ids, id)
		}
		for _, c := range x {
			ids = append(ids, idsWithText(c, text)...)
		}
	case []any:
		for _, c := range x {
			ids = append(ids, idsWithText(c, text)...)
		}
	}
	return ids
}
