package conversation

import (
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/module/agent"
)

var bgShell = agent.HookBackground{Shell: 1}

func (e *env) connectFake() *wsClient {
	e.t.Helper()
	url := "ws" + strings.TrimPrefix(e.server().URL, "http") + "/ws/conversations/fake/" + sid
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(e.t, err)
	e.t.Cleanup(func() { conn.Close() })
	return &wsClient{t: e.t, conn: conn}
}

// fixedLight answers one status for every frame; with a generation it also opens the quiet-stream gate.
type fixedLight struct{ status atomic.Value }

func (l *fixedLight) set(s string) { l.status.Store(s) }
func (l *fixedLight) LightStatus(string, string) (string, bool) {
	s, ok := l.status.Load().(string)
	return s, ok
}

type stillLight struct{ fixedLight }

// 0 is what a plain source reads too: a stream gated on this one would skip its own light
func (*stillLight) LightGeneration() uint64 { return 0 }

func TestProviderWS_CapabilitiesAreTheProvidersOwnAndFollowItsSend(t *testing.T) {
	e, _ := wsEnv(t)
	f := addFake(t, e, nil)
	p := f.env.transcript(idleTurns(1))
	f.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "idle", SeenAt: 1, FrameID: "f1"}}
	want, _ := json.Marshal(f.capabilities("", "", false))
	c := e.connectFake()
	var v struct {
		Conversation struct {
			Provider     string          `json:"provider"`
			Capabilities json.RawMessage `json:"capabilities"`
		} `json:"conversation"`
	}
	require.NoError(t, json.Unmarshal(c.expect("conversation.snapshot").Value, &v))
	assert.Equal(t, "fake", v.Conversation.Provider)
	assert.JSONEq(t, string(want), string(v.Conversation.Capabilities))
	c.expect("approvals.snapshot")
	f.setSend("changed")
	assert.Contains(t, string(c.expect("conversation.capabilities").Value), `"send":"changed"`)
}

func TestProviderWS_ReResolvesWithTheProvidersOwnResolver(t *testing.T) {
	e, _ := wsEnv(t)
	e.transcript(idleTurns(1))
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	c := e.connectFake()
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	settled(t, "the fake's resolver is asked again", func() bool { return f.resolves.Load() >= 3 })
	e.owners.mu.Lock()
	defer e.owners.mu.Unlock()
	assert.Zero(t, e.owners.calls, "Claude Code's resolver was asked")
}

func TestProviderWS_TheLightIsTheProvidersOwn(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve, e.mod.tweak.full = time.Hour, time.Hour
	claude := &stillLight{}
	claude.set("error")
	e.mod.light = claude
	own := &fixedLight{}
	f := addFake(t, e, own)
	p := f.env.transcript(idleTurns(1))
	f.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "running", SeenAt: 1, FrameID: "f1"}}
	c := e.connectFake()
	assert.Equal(t, "running", headerStatus(t, c.expect("conversation.snapshot")))
	c.expect("approvals.snapshot")
	for _, st := range []string{"idle", "waiting"} { // the second change comes after a full pass: the quiet gate is in play
		own.set(st)
		assert.Equal(t, st, headerStatus(t, c.expect("conversation.header")))
	}
}

func TestProviderWS_ReadOnlyHoldsNoResponder(t *testing.T) {
	e, feed := wsEnv(t)
	e.transcript(idleTurns(1))
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	c := e.connectFake()
	c.expect("conversation.snapshot")
	assert.JSONEq(t, `{"approvals":[]}`, string(c.expect("approvals.snapshot").Value))
	holds, subs := feed.state()
	assert.Zero(t, holds)
	assert.Zero(t, subs)
	claude := e.connect(e.server(), "") // the control
	claude.expect("conversation.snapshot")
	claude.expect("approvals.snapshot")
	holds, subs = feed.state()
	assert.Equal(t, 1, holds)
	assert.Equal(t, 1, subs)
}

func TestProviderWS_ReadOnlyTakesNoneOfClaudesState(t *testing.T) {
	e, feed, _, fp := isolationEnv(t)
	c := e.connectFake()
	var frames []wsFrame
	until := func(typ string) {
		t.Helper()
		for i := 0; i < 10; i++ {
			f := c.read()
			frames = append(frames, f)
			if f.Type == typ {
				return
			}
		}
		t.Fatalf("no %s frame: %+v", typ, frames)
	}
	until("approvals.snapshot")
	feed.emit("open", approval("a1"))
	e.mod.stages.begin(sid, "b", "another", e.mod.tune.now())
	// two increments: at least one full poll ran after everything above
	appendRows(t, fp, userRow("u9", 90, "wait for it"))
	until("conversation.changes")
	appendRows(t, fp, userRow("u10", 91, "and more"))
	until("conversation.changes")
	running := []string{"", "u9", "u10"} // the newest turn of the snapshot and of each changes frame
	for _, f := range frames {
		switch f.Type {
		case "conversation.snapshot":
			assertNoClaudeState(t, f.Type, string(f.Value), running[0])
		case "conversation.changes":
			running = running[1:]
			assertNoClaudeState(t, f.Type, string(f.Value), running[0])
		case "approvals.snapshot":
			assert.JSONEq(t, `{"approvals":[]}`, string(f.Value))
		}
		assert.NotEqual(t, "conversation.stages", f.Type)
		assert.NotEqual(t, "approval", f.Type)
	}
	assert.Equal(t, stageEntered, claudeStage(e), "the fake's polls must not move Claude Code's stage")
}

// The whole-ledger frame of a cursor resume is Claude Code's state: a readOnly provider's resume has none.
func TestProviderWS_ReadOnlyResumeSendsNoStages(t *testing.T) {
	e, _ := wsEnv(t)
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	e.mod.stages.begin(sid, "a", "x", time.Now())
	snap := decode(t, e.get(fakeURL))
	url := "ws" + strings.TrimPrefix(e.server().URL, "http") + "/ws/conversations/fake/" + sid + "?after=" + snap.Cursor
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)
	t.Cleanup(func() { conn.Close() })
	c := &wsClient{t: t, conn: conn}
	c.expect("conversation.changes")
	c.expect("approvals.snapshot")
	noFrameWithin(t, c, 150*time.Millisecond)
}
