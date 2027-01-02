package conversation

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/promptq"
)

// A sent slash command is followed through the transcript rows Claude Code writes for it.

// commandRow is the user row of a command: no promptSource, the command in tags.
func commandRow(uuid string, sec float64, name, args string) string {
	o := common("user", uuid, sec)
	o["message"] = obj{"role": "user", "content": "<command-name>" + name + "</command-name>\n            <command-message>" +
		strings.TrimPrefix(name, "/") + "</command-message>\n            <command-args>" + args + "</command-args>"}
	return row(o)
}

// localCommandRow is the system form of the same.
func localCommandRow(uuid string, sec float64, name string) string {
	o := common("system", uuid, sec)
	o["subtype"], o["isMeta"], o["level"] = "local_command", true, "info"
	o["content"] = "<command-name>" + name + "</command-name>\n<command-args></command-args>"
	return row(o)
}

func observeTranscript(t *testing.T, e *env, path, session string, now time.Time) {
	t.Helper()
	e.owners.own = []convfeed.Owner{{TranscriptPath: path, Status: "idle", SeenAt: 1}}
	entry, release, err := e.mod.cache.Acquire(t.Context(), session)
	require.NoError(t, err)
	defer release()
	require.NoError(t, entry.Exclusive(t.Context(), func() error { return e.mod.refresh(t.Context(), e.mod.claude(), entry, session) }))
	e.mod.tune.now = func() time.Time { return now }
	e.mod.observeStages(session, entry)
}

func TestSlashStages_ACommandIsReadByItsRow(t *testing.T) {
	const enter = 80.0 // seconds in the fixtures' epoch
	sent := time.UnixMilli(1791378000000 + int64(enter*1000))
	for name, c := range map[string]struct {
		text string
		rows []string
		read string // the item that reads it, "" for none
	}{
		// written once the compaction ended, stamped when it was sent
		"compact": {"/compact", []string{
			row(obj{"type": "system", "subtype": "compact_boundary", "uuid": "cb", "timestamp": at(200), "sessionId": sid, "content": "Conversation compacted", "compactMetadata": obj{"trigger": "manual"}}),
			commandRow("c1", enter+0.5, "/compact", ""),
		}, "c1"},
		"context as a user row":        {"/context", []string{commandRow("c1", enter+0.5, "/context", "")}, "c1"},
		"context as a system row":      {"/context", []string{localCommandRow("c1", enter+0.5, "/context")}, "c1"},
		"custom with arguments":        {"/mine do this", []string{commandRow("c1", enter+0.5, "/mine", "do this")}, "c1"},
		"an ordinary message":          {"hello", []string{userRow("c1", enter+0.5, "hello")}, "c1"},
		"the same command long before": {"/context", []string{commandRow("c0", 10, "/context", "")}, ""},
		"nothing took effect":          {"/clear", nil, ""},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			p := e.transcript(idleTurns(1))
			e.mod.stages.begin(sid, "a", c.text, sent)
			e.mod.stages.set(sid, "a", stageEntered, "", "fill", sent)
			appendRows(t, p, c.rows...)
			observeTranscript(t, e, p, sid, sent.Add(3*time.Minute))
			all, _ := e.mod.stages.snapshot(sid, sent.Add(3*time.Minute))
			require.Len(t, all, 1)
			if c.read == "" {
				assert.Equal(t, stageEntered, all[0].Stage)
				return
			}
			assert.Equal(t, stageRead, all[0].Stage)
			assert.Contains(t, all[0].ItemID, c.read)
		})
	}
}

// /clear writes its row into the new session's file: the old id is never read, and asking again types nothing.
func TestSlashStages_ClearMovesTheOwnerAndTheOldIdStays(t *testing.T) {
	s := newSlashTyped(t)
	old := s.env.transcript(idleTurns(1))
	answer(t, s.submit("k1", "/clear"), 200, "handed", "fill", "")

	next := filepath.Join(filepath.Dir(old), otherSID+".jsonl")
	require.NoError(t, os.WriteFile(next, []byte(strings.ReplaceAll(commandRow("c1", 80, "/clear", ""), sid, otherSID)+"\n"), 0o644))
	o := s.owner
	o.SessionID = otherSID
	s.mod.td.owners = tResolver{found: true, owner: o}
	observeTranscript(t, s.env, next, otherSID, time.Now())
	observeTranscript(t, s.env, old, sid, time.Now())

	assert.Equal(t, stageEntered, stagesOf(s.mod)["k1"].Stage)
	answer(t, s.submit("k1", "/clear"), 200, "handed", "fill", "")
	assert.Equal(t, 1, s.keys.n())
	assert.Equal(t, 1, s.fm.count(promptq.KindFill))
}
