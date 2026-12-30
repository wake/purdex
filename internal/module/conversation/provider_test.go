package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convturns"
	"github.com/wake/purdex/internal/team"
)

// fakeProvider is a second, read-only provider with its own cache, transcript root, owners and capability table.
type fakeProvider struct {
	env      *env // only for transcript(): the fake's own root
	owners   *fakeOwners
	cache    *convfeed.Cache
	resolves atomic.Int32
	backend  string // when set, replaces the backend the resolver reported
	mu       sync.Mutex
	send     string
}

func (f *fakeProvider) capabilities(string, string, bool) *convmodel.Capabilities {
	f.mu.Lock()
	defer f.mu.Unlock()
	return &convmodel.Capabilities{Source: "rollout", Send: f.send, Reasons: map[string]string{"interrupt": "not_wired"}}
}

func (f *fakeProvider) setSend(v string) {
	f.mu.Lock()
	f.send = v
	f.mu.Unlock()
}

func addFake(t *testing.T, e *env, light LightSource) *fakeProvider {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(filepath.Join(home, ".claude", "projects"), 0o755))
	f := &fakeProvider{env: &env{t: t, home: home}, owners: &fakeOwners{}, cache: convfeed.NewCache(convfeed.CacheOptions{})}
	r := &convfeed.Resolver{Home: home, Owners: f.owners}
	e.mod.others = map[string]provider{"fake": {name: "fake", cache: f.cache, capabilities: f.capabilities, light: light, readOnly: true,
		resolve: func(ctx context.Context, sid string) (convfeed.Source, error) {
			f.resolves.Add(1)
			src, err := r.Resolve(ctx, sid)
			if f.backend != "" {
				src.Backend = f.backend
			}
			return src, err
		}}}
	return f
}

const (
	claudeURL = "/api/conversations/claude/" + sid
	fakeURL   = "/api/conversations/fake/" + sid
)

func TestProvider_SameSessionIDKeepsEachProvidersContent(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(2))
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(3))
	for _, c := range []struct {
		url, name string
		turns     int
	}{{claudeURL, "claude", 2}, {fakeURL, "fake", 3}, {claudeURL, "claude", 2}} {
		w := e.get(c.url)
		s := decode(t, w)
		assert.Equal(t, c.turns, s.Window.TotalTurns, c.name)
		assert.Equal(t, c.name, s.Conversation.Key.Provider)
		assert.Contains(t, w.Body.String(), `},"provider":"`+c.name+`",`)
	}
}

func TestProvider_AFullCacheLeavesTheOtherProviderAnswering(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(1))
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	e.mod.cache = convfeed.NewCache(convfeed.CacheOptions{Max: 1})
	_, release, err := e.mod.cache.Acquire(t.Context(), "pinned")
	require.NoError(t, err)
	defer release()
	assert.Equal(t, "busy", errCode(t, e.get(claudeURL), 503))
	decode(t, e.get(fakeURL))
}

func TestProvider_CapabilitiesAreTheProvidersOwnOverHTTP(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	p := f.env.transcript(idleTurns(1))
	f.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "idle", SeenAt: 1, FrameID: "f1"}}
	want, _ := json.Marshal(f.capabilities("", "", false))
	var v struct {
		Conversation struct {
			Capabilities json.RawMessage `json:"capabilities"`
		} `json:"conversation"`
	}
	require.NoError(t, json.Unmarshal(e.get(fakeURL).Body.Bytes(), &v))
	assert.JSONEq(t, string(want), string(v.Conversation.Capabilities)) // live, no mod: still no send
}

func TestProvider_WriteAndSubagentRoutesRefuseASecondProvider(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	sender := &fakeSender{owner: true}
	e.sender(sender)
	assert.Equal(t, "provider_unsupported", errCode(t, e.post(fakeURL+"/submit", `{"text":"x","client_msg_id":"c"}`), 404))
	assert.Equal(t, "provider_unsupported", errCode(t, e.post(fakeURL+"/interrupt", `{}`), 404))
	assert.Equal(t, "provider_unsupported", errCode(t, e.get(fakeURL+"/subagents/abc"), 404))
	assert.Zero(t, sender.submits+sender.interrup)
}

func TestProvider_UnregisteredIsRefusedOnEveryRouteBeforeAnything(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	base := "/api/conversations/gemini/not-a-uuid"
	for _, url := range []string{base, base + "/prompts", base + "/subagents/abc", "/ws/conversations/gemini/not-a-uuid"} {
		assert.Equal(t, "provider_unsupported", errCode(t, e.get(url), 404), url)
	}
	for _, url := range []string{base + "/search", base + "/submit", base + "/interrupt"} {
		assert.Equal(t, "provider_unsupported", errCode(t, e.post(url, `{"q":"xx"}`), 404), url)
	}
	assert.Zero(t, e.owners.calls+f.owners.calls)
	assert.Zero(t, e.mod.cache.Len()+f.cache.Len())
}

func TestProvider_PromptsAndSearchReadTheSecondProvider(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(2)) // Claude Code has no transcript: only the fake's can answer
	e.mod.searchSem, e.mod.now = make(chan struct{}, maxSearches), time.Now
	assert.Contains(t, e.get(fakeURL+"/prompts").Body.String(), "question 1")
	assert.Contains(t, e.post(fakeURL+"/search", `{"q":"answer 1"}`).Body.String(), "answer 1")
}

func TestProvider_TurnReadersLookTheProviderUp(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(1))
	f := addFake(t, e, nil)
	p := f.env.transcript(idleTurns(3))
	_, err := e.mod.LastTurns(t.Context(), "gemini", sid, 5)
	assert.ErrorIs(t, err, convturns.ErrUnsupportedProvider)
	_, err = e.mod.TurnsFrom(t.Context(), "gemini", sid, "")
	assert.ErrorIs(t, err, convturns.ErrUnsupportedProvider)
	turns, err := e.mod.LastTurns(t.Context(), "fake", sid, 5)
	require.NoError(t, err)
	assert.Len(t, turns, 3)
	from, err := e.mod.TurnsFrom(t.Context(), "fake", sid, "")
	require.NoError(t, err)
	assert.Len(t, from.Turns, 3)
	assert.Equal(t, p, from.Path)
}

func TestProvider_EveryCacheIsSweptAndStopWaitsForEverySweeper(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	var block atomic.Bool
	entered, unblock := make(chan struct{}, 1), make(chan struct{})
	// Sweep reads the clock: blocking it holds the second provider's sweeper in the middle of a sweep
	clock := func() time.Time {
		if block.Load() {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-unblock
		}
		return time.Now()
	}
	e.mod.cache = convfeed.NewCache(convfeed.CacheOptions{Idle: time.Millisecond})
	fc := convfeed.NewCache(convfeed.CacheOptions{Idle: time.Millisecond, Now: clock})
	p := e.mod.others["fake"]
	p.cache, f.cache = fc, fc
	e.mod.others["fake"] = p
	e.mod.tweak.sweep = 5 * time.Millisecond
	swept := func() {
		t.Helper()
		for _, c := range []*convfeed.Cache{e.mod.cache, f.cache} {
			_, release, err := c.Acquire(t.Context(), sid)
			require.NoError(t, err)
			release()
		}
		settled(t, "both caches swept", func() bool { return e.mod.cache.Len()+f.cache.Len() == 0 })
	}
	for i := 0; i < 2; i++ { // the second round is a restart
		require.NoError(t, e.mod.Start(t.Context()))
		swept()
		if i == 0 {
			require.NoError(t, e.mod.Stop(t.Context()))
		}
	}
	block.Store(true)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the second cache is not being swept")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	err := e.mod.Stop(ctx)
	block.Store(false)
	close(unblock)
	assert.True(t, errors.Is(err, context.DeadlineExceeded), "Stop returned %v with a sweeper still running", err)
	require.NoError(t, e.mod.Stop(t.Context()))
}

// claudeState is what Claude Code's side holds for the session, each item of which a read-only provider must not show.
var claudeState = []string{`"client_msg_id"`, `"stages"`, `"predecessor"`, `"background"`, `"status":"waiting"`, `"outcome":"interrupted"`}

// isolationEnv puts every kind of Claude Code state on the session id both providers use. Claude Code's owner is an
// execution (status waiting); the fake's is a running pane whose backend says execution too, so an unguarded worker
// light lookup would reach it.
func isolationEnv(t *testing.T) (*env, *fakeFeed, *fakeProvider, string) {
	t.Helper()
	e, x := execEnv(t)
	feed := &fakeFeed{open: []team.Approval{approval("a1")}}
	e.mod.feed = feed
	rows := userRow("uq", 80, "wait for it") + "\n" // one turn, still running
	x.owner, x.ok = convfeed.ExecOwner{ExecID: "E1", Light: "waiting", TranscriptPath: e.transcript(rows), Live: true}, true
	f := addFake(t, e, nil)
	f.backend = "execution"
	fp := f.env.transcript(rows)
	f.owners.own = []convfeed.Owner{{TranscriptPath: fp, Status: "running", SeenAt: 1, FrameID: "f1"}}

	now := time.UnixMilli(1791378000000 + 80_000) // the fixtures' epoch
	e.mod.tune.now = func() time.Time { return now }
	e.mod.stages.begin(sid, "a", "wait for it", now)
	e.mod.stages.set(sid, "a", stageEntered, "", "fill", now)
	e.sender(&fakeSender{echo: map[string]string{"wait for it": "cm-echo"}})
	clr := &fakePred{}
	clr.set(sid, prevSID, 1000)
	e.mod.clearPred = clr
	aborts := &fakeAborts{}
	aborts.set(now.Add(time.Second))
	e.mod.aborts = aborts
	bg := &fakeBackground{}
	bg.set(bgShell, true)
	e.mod.bg = bg
	return e, feed, f, fp
}

// assertNoClaudeState checks a body for claudeState. In an increment (running != "") an earlier turn is interrupted by the
// transcript itself, so there the abort shows as the newest turn not running.
func assertNoClaudeState(t *testing.T, what, body, running string) {
	t.Helper()
	states := claudeState
	if running != "" {
		states = claudeState[:len(claudeState)-1]
		assert.Regexp(t, `"id":"`+running+`"[^}]*"outcome":"running"`, body, what)
	}
	for _, s := range states {
		assert.NotContains(t, body, s, what)
	}
}

func TestProvider_ReadOnlyHTTPTakesNoneOfClaudesState(t *testing.T) {
	e, _, _, fp := isolationEnv(t)
	first := e.get(fakeURL)
	s := decode(t, first)
	assertNoClaudeState(t, "snapshot", first.Body.String(), "")
	appendRows(t, fp, userRow("u9", 90, "wait for it"))
	inc := e.get(fakeURL + "?after=" + s.Cursor)
	require.Contains(t, inc.Body.String(), `"changes"`)
	assertNoClaudeState(t, "increment", inc.Body.String(), "u9")
	assert.Equal(t, stageEntered, claudeStage(e), "the fake's reads must not move Claude Code's stage")

	// the control: the same state shows on Claude Code's side
	body := e.get(claudeURL).Body.String()
	for _, want := range claudeState {
		assert.Contains(t, body, want)
	}
}

// claudeStage is where the message isolationEnv sent is now.
func claudeStage(e *env) string {
	all, _ := e.mod.stages.snapshot(sid, e.mod.tune.now())
	for _, s := range all {
		if s.ClientMsgID == "a" {
			return s.Stage
		}
	}
	return ""
}
