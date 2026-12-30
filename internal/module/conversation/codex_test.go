package conversation

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/team"
)

const (
	codexSID = "00000000-0000-4000-8000-0000000000c1"
	codexURL = "/api/conversations/codex/" + codexSID
	// codexCaps is the whole table a Codex conversation declares, live or not.
	codexCaps = `{"source":"rollout","text_streaming":"message","thinking":"duration","usage":"full","subagent":"partial",
		"reasons":{"answer_question":"not_wired","answer_permission":"not_wired","answer_plan":"not_wired","todo":"not_wired",
		"background_tasks":"not_wired","peer_inbound":"not_wired","send":"not_wired","interrupt":"not_wired","steer":"not_wired","send_now":"not_wired"}}`
)

// fakeCodex is the agent module's Codex half: its panes and light answer for the kind "codex" only.
type fakeCodex struct {
	mu     sync.Mutex
	panes  []agent.PaneOwner
	status string
	gen    atomic.Uint64
}

func (f *fakeCodex) ConfirmedOwnersOf(_ context.Context, kind, _ string) ([]agent.PaneOwner, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if kind != "codex" {
		return nil, nil
	}
	return f.panes, nil
}

func (f *fakeCodex) LightStatusOf(kind, _, frameID string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if kind != "codex" || frameID != "c1" || f.status == "" {
		return "", false
	}
	return f.status, true
}

func (f *fakeCodex) LightGeneration() uint64 { return f.gen.Load() }

func (f *fakeCodex) light(status string) {
	f.mu.Lock()
	f.status = status
	f.mu.Unlock()
	f.gen.Add(1)
}

// live puts a Codex pane on the rollout at path.
func (f *fakeCodex) live(path, status string) {
	f.mu.Lock()
	f.panes = []agent.PaneOwner{{TranscriptPath: path, Status: status, LastSeenAt: 1, FrameID: "c1", AgentType: "codex"}}
	f.mu.Unlock()
	f.light(status)
}

// writeRollout puts the synthetic codex-conversation rollout under home as the session id's file.
func writeRollout(t *testing.T, home, id string) string {
	t.Helper()
	raw, err := os.ReadFile("../../../testdata/conversation/v1/codex-rollout/codex-conversation/input.jsonl")
	require.NoError(t, err)
	p := filepath.Join(home, ".codex", "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-"+id+".jsonl")
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o755))
	require.NoError(t, os.WriteFile(p, bytes.ReplaceAll(raw, []byte("session-1"), []byte(id)), 0o644))
	return p
}

// codexTurn is the rows of one more, still running turn in which the person said text.
func codexTurn(id, text string) []string {
	event := func(ordinal int, payload obj) string {
		return row(obj{"timestamp": "2026-01-01T00:00:30.000Z", "ordinal": ordinal, "type": "event_msg", "payload": payload})
	}
	return []string{
		event(20, obj{"type": "task_started", "turn_id": "turn-3", "started_at": 1767225630}),
		event(21, obj{"type": "item_completed", "thread_id": id, "turn_id": "turn-3", "started_at_ms": 1767225630100, "completed_at_ms": 1767225630100,
			"item": obj{"type": "UserMessage", "id": "item-user-3", "content": []obj{{"type": "text", "text": text, "text_elements": []obj{}}}}}),
	}
}

// addCodex registers the real Codex provider on the env, over its own temporary home.
func addCodex(t *testing.T, e *env, id string) (*fakeCodex, string) {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	src := &fakeCodex{}
	if e.mod.others == nil {
		e.mod.others = map[string]provider{}
	}
	e.mod.others["codex"] = e.mod.codex(src, home)
	return src, writeRollout(t, home, id)
}

type codexSnapshot struct {
	Conversation struct {
		Provider     string          `json:"provider"`
		Capabilities json.RawMessage `json:"capabilities"`
	} `json:"conversation"`
}

func assertCodexCaps(t *testing.T, body []byte) {
	t.Helper()
	var s codexSnapshot
	require.NoError(t, json.Unmarshal(body, &s))
	assert.Equal(t, "codex", s.Conversation.Provider)
	assert.JSONEq(t, codexCaps, string(s.Conversation.Capabilities))
}

func TestCodex_SnapshotOfARollout(t *testing.T) {
	e := newEnv(t)
	addCodex(t, e, codexSID)
	w := e.get(codexURL)
	s := decode(t, w)
	assert.Equal(t, 2, s.Window.TotalTurns)
	assert.Equal(t, "ended", s.Header.Status)
	assertCodexCaps(t, w.Body.Bytes())
}

func TestCodex_PromptsAndSearch(t *testing.T) {
	e := newEnv(t)
	addCodex(t, e, codexSID)
	e.mod.searchSem, e.mod.now = make(chan struct{}, maxSearches), time.Now
	assert.Contains(t, e.get(codexURL+"/prompts").Body.String(), "Is that count shown anywhere?")
	assert.Contains(t, e.post(codexURL+"/search", `{"q":"skips the line"}`).Body.String(), "item-answer-1")
}

func TestCodex_ALivePaneStillTakesNoInput(t *testing.T) {
	e := newEnv(t)
	src, p := addCodex(t, e, codexSID)
	src.live(p, "running")
	e.sender(&fakeSender{owner: true}) // a mod owning this id is Claude Code's business
	w := e.get(codexURL)
	s := decode(t, w)
	assert.True(t, s.Header.Live)
	assert.Equal(t, "running", s.Header.Status)
	assertCodexCaps(t, w.Body.Bytes())
}

func TestCodex_WriteAndSubagentRoutesRefuse(t *testing.T) {
	te := newTEnv(t)
	addCodex(t, te.env, sid)
	base := "/api/conversations/codex/" + sid
	assert.Equal(t, "provider_unsupported", errCode(t, te.post(base+"/submit", `{"text":"x","client_msg_id":"c"}`), 404))
	assert.Equal(t, "provider_unsupported", errCode(t, te.post(base+"/interrupt", `{}`), 404))
	assert.Equal(t, "provider_unsupported", errCode(t, te.get(base+"/subagents/abc"), 404))
	pane := tOwner
	pane.AgentType = "codex"
	te.mod.td.owners = tResolver{found: true, owner: pane}
	errOf(t, te.submit("v1", "x"), 409, "not_claude")
	assert.Zero(t, te.keys.n())
	assert.Empty(t, te.fm.jobs)
}

func TestCodex_SameSessionIDAsClaudeCodeSharesNothing(t *testing.T) {
	e, feed, _, _ := isolationEnv(t)
	src, p := addCodex(t, e, sid)
	src.live(p, "running")
	base := "/api/conversations/codex/" + sid
	body := e.get(base).Body.String()
	assert.Contains(t, body, "What does the parser do with an empty line?")
	assert.NotContains(t, body, "wait for it")
	assertNoClaudeState(t, "codex snapshot", body, "")

	c := e.connectAt("codex", sid)
	c.expect("conversation.snapshot")
	assert.JSONEq(t, `{"approvals":[]}`, string(c.expect("approvals.snapshot").Value))
	feed.emit("open", approval("a2"))
	appendRows(t, p, codexTurn(sid, "wait for it")...) // the text Claude Code's stage is waiting for
	f := c.expect("conversation.changes")              // neither an approval nor a stages frame came first
	assertNoClaudeState(t, "codex changes", string(f.Value), "turn-3")
	holds, subs := feed.state()
	assert.Zero(t, holds)
	assert.Zero(t, subs)
	assert.Equal(t, stageEntered, claudeStage(e))

	claude := e.get("/api/conversations/claude/" + sid).Body.String()
	assert.Contains(t, claude, "wait for it")
	assert.NotContains(t, claude, "empty line")
}

func TestCodex_TurnReaders(t *testing.T) {
	e := newEnv(t)
	_, p := addCodex(t, e, codexSID)
	turns, err := e.mod.LastTurns(t.Context(), "codex", codexSID, 5)
	require.NoError(t, err)
	assert.Len(t, turns, 2)
	from, err := e.mod.TurnsFrom(t.Context(), "codex", codexSID, "")
	require.NoError(t, err)
	assert.Len(t, from.Turns, 2)
	assert.Equal(t, p, from.Path)
}

// claudeOnlyAgent is an agent service without the Codex lookups.
type claudeOnlyAgent struct{}

func (claudeOnlyAgent) ConfirmedOwners(context.Context, string) ([]agent.PaneOwner, error) {
	return nil, nil
}

type fakeAgent struct {
	claudeOnlyAgent
	*fakeCodex
}

func initModule(t *testing.T, agentSvc any) (*Module, error) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	c := core.New(core.CoreDeps{Config: &config.Config{HostID: "h1:abc"}})
	c.Registry.Register(agentKey, agentSvc)
	c.Registry.Register(team.ApprovalFeedKey, &fakeFeed{})
	m := New()
	return m, m.Init(c)
}

func TestCodex_InitNeedsTheCodexLookups(t *testing.T) {
	m, err := initModule(t, claudeOnlyAgent{})
	require.ErrorContains(t, err, "CodexSource")
	assert.Equal(t, false, m.Status()["ready"])
}

func TestCodex_InitRegistersItAndStartSweepsItsCache(t *testing.T) {
	m, err := initModule(t, fakeAgent{fakeCodex: &fakeCodex{}})
	require.NoError(t, err)
	p, ok := m.provider("codex")
	require.True(t, ok)
	assert.True(t, p.readOnly)
	p.cache = convfeed.NewCache(convfeed.CacheOptions{Idle: time.Millisecond}) // the default idle is minutes
	m.others["codex"] = p
	m.tweak.sweep = 5 * time.Millisecond
	require.NoError(t, m.Start(t.Context()))
	t.Cleanup(func() { require.NoError(t, m.Stop(context.Background())) })
	_, release, err := p.cache.Acquire(t.Context(), codexSID)
	require.NoError(t, err)
	release()
	settled(t, "the Codex cache is swept", func() bool { return p.cache.Len() == 0 })
}
