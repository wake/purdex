package session

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/module/hostconfig"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
)

func TestLaunchLineFor(t *testing.T) {
	const tpl = "claude --resume {id}"
	cases := []struct {
		name                          string
		kind, sid, model, effort, tpl string
		want                          string
	}{
		{"fresh", "fresh", "", "", "", tpl, "claude"},
		{"continue", "continue", "", "", "", tpl, "claude --continue"},
		{"resume with template", "resume", "abc-123_X", "", "", tpl, "claude --resume abc-123_X"},
		{"resume without template", "resume", "abc-123_X", "", "", "", "claude --resume 'abc-123_X'"},
		{"model with 1m suffix", "fresh", "", "opus[1m]", "", tpl, "claude --model 'opus[1m]'"},
		{"model and effort", "continue", "", "sonnet", "high", tpl, "claude --continue --model 'sonnet' --effort 'high'"},
		{"resume model effort", "resume", "s1", "opus", "max", tpl, "claude --resume s1 --model 'opus' --effort 'max'"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := launchLineFor(c.kind, c.sid, c.model, c.effort, c.tpl)
			require.NoError(t, err)
			assert.Equal(t, c.want, got)
		})
	}
}

func TestLaunchLineFor_RejectsUnvalidatedValues(t *testing.T) {
	cases := []struct{ name, kind, sid, model, effort, tpl string }{
		{"bad model", "fresh", "", "opus; rm -rf /", "", ""},
		{"model with quote", "fresh", "", "o'pus", "", ""},
		{"bad effort", "fresh", "", "", "extreme", ""},
		{"effort wrong case", "fresh", "", "", "High", ""},
		{"resume id with space", "resume", "a b", "", "", ""},
		{"resume id with shell", "resume", "a;b", "", "", "claude --resume {id}"},
		{"resume without id", "resume", "", "", "", ""},
		{"unknown kind", "bogus", "", "", "", ""},
		{"empty template line", "resume", "s1", "", "", "   "},
		{"template without the id", "resume", "s1", "", "", "claude --continue"}, // it would start a conversation nobody asked for
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := launchLineFor(c.kind, c.sid, c.model, c.effort, c.tpl)
			assert.Error(t, err)
			assert.Empty(t, got)
		})
	}
}

func TestLaunchParamsHash(t *testing.T) {
	base := launchesRequest{ID: "i1", Cwd: "/a", Kind: "resume", SessionID: "s", Model: "m", Effort: "low", Title: "t"}
	h := launchParamsHash(base)
	assert.Equal(t, h, launchParamsHash(base))
	other := base
	other.ID = "i2"
	assert.Equal(t, h, launchParamsHash(other), "the id is not part of the hash")
	for name, mut := range map[string]func(r *launchesRequest){
		"cwd": func(r *launchesRequest) { r.Cwd = "/b" }, "kind": func(r *launchesRequest) { r.Kind = "fresh" },
		"session_id": func(r *launchesRequest) { r.SessionID = "s2" }, "model": func(r *launchesRequest) { r.Model = "n" },
		"effort": func(r *launchesRequest) { r.Effort = "high" }, "title": func(r *launchesRequest) { r.Title = "u" },
	} {
		r := base
		mut(&r)
		assert.NotEqual(t, h, launchParamsHash(r), name)
	}
	// field boundaries are not ambiguous
	a := launchesRequest{Cwd: "/a", Kind: "b"}
	b := launchesRequest{Cwd: "/ab", Kind: ""}
	assert.NotEqual(t, launchParamsHash(a), launchParamsHash(b))
}

// ---------------------------------------------------------------------------
// POST /api/sessions/launches (handler)
// ---------------------------------------------------------------------------

const (
	lcID   = "123e4567-e89b-42d3-a456-426614174000"
	lcName = "ag-123e4567e8"
)

// lcFacts answers RootSession "found" once any keys were typed (the conversation appears after the launch line goes out), or
// from the first call when always is set (an agent already running).
type lcFacts struct {
	fakeFacts
	fake   *tmux.FakeExecutor
	always bool
	need   int // found once this many lines were typed (0 = 1)
	sid    string
	errs   int // once a line was typed, this many asks fail first (-1 = every one)
}

func (f *lcFacts) RootSession(context.Context, string) (string, bool, error) {
	n := f.need
	if n == 0 {
		n = 1
	}
	if f.errs != 0 && len(f.fake.RawKeysSent()) >= n {
		if f.errs > 0 {
			f.errs--
		}
		return "", false, errors.New("frames unreadable")
	}
	if f.always || len(f.fake.RawKeysSent()) >= n {
		return f.sid, true, nil
	}
	return "", false, nil
}

type lcTitles struct {
	mu    sync.Mutex
	calls [][2]string
	names map[string]string // the name each conversation holds now
	err   error
}

func (t *lcTitles) Claim(sid, label string, _ time.Time) (store.PeerLabel, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.calls = append(t.calls, [2]string{sid, label})
	if t.names == nil {
		t.names = map[string]string{}
	}
	t.names[sid] = label
	return store.PeerLabel{}, t.err
}

func (t *lcTitles) ClaimIfAbsent(sid, label string, now time.Time) (store.PeerLabel, bool, error) {
	t.mu.Lock()
	_, held := t.names[sid]
	t.mu.Unlock()
	if held {
		return store.PeerLabel{}, false, t.err
	}
	p, err := t.Claim(sid, label, now)
	return p, err == nil, err
}

type lcRig struct {
	mod    *SessionModule
	fake   *tmux.FakeExecutor
	mux    *http.ServeMux
	facts  *lcFacts
	titles *lcTitles
	dir    string
}

func newLcRig(t *testing.T) *lcRig {
	t.Helper()
	mod, _, fake := newTestModule(t)
	mod.tmuxInstanceFn = instanceOf(fake.Instance)
	fake.SetInstance(launchInstance)
	mod.launchPoll, mod.launchWait = time.Millisecond, 150*time.Millisecond
	facts := &lcFacts{fake: fake, sid: "conv-1"}
	mod.core.Registry.Register(AgentRunningKey, facts)
	mod.core.Registry.Register(hostconfig.ResumeTemplatesKey, fakeTemplates(hostconfig.DefaultResumeTemplates))
	titles := &lcTitles{}
	mod.SetLaunchTitles(titles)
	mux := http.NewServeMux()
	mod.RegisterRoutes(mux)
	return &lcRig{mod: mod, fake: fake, mux: mux, facts: facts, titles: titles, dir: t.TempDir()}
}

func (r *lcRig) req(m map[string]any) map[string]any {
	out := map[string]any{"id": lcID, "cwd": r.dir, "kind": "fresh"}
	for k, v := range m {
		if v == nil {
			delete(out, k)
		} else {
			out[k] = v
		}
	}
	return out
}

func (r *lcRig) post(t *testing.T, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	b, err := json.Marshal(body)
	require.NoError(t, err)
	return r.postRaw(string(b), context.Background())
}

func (r *lcRig) postRaw(body string, ctx context.Context) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/launches", strings.NewReader(body)).WithContext(ctx)
	w := httptest.NewRecorder()
	r.mux.ServeHTTP(w, req)
	return w
}

func (r *lcRig) typed() []string {
	var out []string
	for _, k := range r.fake.RawKeysSent() {
		out = append(out, strings.Join(k.Keys, ""))
	}
	return out
}

func lcBody(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &m), w.Body.String())
	return m
}

func (r *lcRig) sessions() int {
	s, _ := r.fake.ListSessions(context.Background())
	return len(s)
}

func TestLaunches_EveryBadRequestCreatesNothing(t *testing.T) {
	r := newLcRig(t)
	file := r.dir + "/f"
	require.NoError(t, os.WriteFile(file, nil, 0o600))
	cases := map[string]map[string]any{
		"id missing":          {"id": nil},
		"id not uuid":         {"id": "nope"},
		"id uuid v1":          {"id": "123e4567-e89b-12d3-a456-426614174000"},
		"cwd missing":         {"cwd": nil},
		"cwd relative":        {"cwd": "a/b"},
		"cwd tilde":           {"cwd": "~"},
		"cwd absent dir":      {"cwd": r.dir + "/nope"},
		"cwd is a file":       {"cwd": file},
		"kind bad":            {"kind": "bogus"},
		"session_id on fresh": {"session_id": "abc"},
		"resume without id":   {"kind": "resume"},
		"resume bad id":       {"kind": "resume", "session_id": "a b"},
		"model bad":           {"model": "x; y"},
		"effort bad":          {"effort": "ultra"},
		"title bad":           {"title": "a\x1b[31mb"},
	}
	for name, mut := range cases {
		w := r.post(t, r.req(mut))
		assert.Equal(t, http.StatusBadRequest, w.Code, name+": "+w.Body.String())
		assert.Equal(t, "bad_request", lcBody(t, w)["error"], name)
	}
	assert.Equal(t, http.StatusBadRequest, r.postRaw("{not json", context.Background()).Code)
	assert.Equal(t, http.StatusBadRequest, r.postRaw(`{"id":"`+lcID+`","title":"`+strings.Repeat("a", 20000)+`"}`, context.Background()).Code, "body over the limit")
	assert.Equal(t, 0, r.sessions())
	assert.Empty(t, r.typed())
}

func TestLaunches_FirstLaunchCreatesTypesWaitsAndTitles(t *testing.T) {
	r := newLcRig(t)
	w := r.post(t, r.req(map[string]any{"model": "opus[1m]", "effort": "high", "title": "mei · ch"}))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	b := lcBody(t, w)
	assert.Equal(t, "conv-1", b["session_id"])
	assert.Equal(t, false, b["replayed"])
	assert.Equal(t, launchInstance, b["tmux_instance"])
	assert.NotEmpty(t, b["code"])
	assert.Equal(t, 1, r.sessions())
	assert.True(t, r.fake.HasSession(lcName))
	assert.Equal(t, []string{"claude --model 'opus[1m]' --effort 'high'" + tmux.KeyEnter}, r.typed())
	r.titles.mu.Lock()
	defer r.titles.mu.Unlock()
	assert.Equal(t, [][2]string{{"conv-1", "mei · ch"}}, r.titles.calls)
}

func TestLaunches_ResumeTypesTheHostTemplateLine(t *testing.T) {
	r := newLcRig(t)
	w := r.post(t, r.req(map[string]any{"kind": "resume", "session_id": "abc-1"}))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Equal(t, []string{"claude --resume abc-1" + tmux.KeyEnter}, r.typed())
}

type failingTemplates struct{}

func (failingTemplates) ResumeTemplates() (map[string]hostconfig.ResumeTemplatePair, error) {
	return nil, errors.New("unreadable")
}

// The host's resume template is the owner's: a failed read or an emptied line types nothing (no default in its place), and the
// claim is free again for the resend once the template is back.
func TestLaunches_UnusableResumeTemplateTypesNothing(t *testing.T) {
	for name, tpl := range map[string]any{"read fails": failingTemplates{}, "emptied": fakeTemplates{"cc": {Exact: ""}}} {
		t.Run(name, func(t *testing.T) {
			r := newLcRig(t)
			r.mod.core.Registry.Register(hostconfig.ResumeTemplatesKey, tpl)
			body := r.req(map[string]any{"kind": "resume", "session_id": "abc-1"})
			w := r.post(t, body)
			assert.Equal(t, http.StatusInternalServerError, w.Code, w.Body.String())
			assert.Equal(t, "internal", lcBody(t, w)["error"])
			assert.Empty(t, r.typed())

			r.mod.core.Registry.Register(hostconfig.ResumeTemplatesKey, fakeTemplates(hostconfig.DefaultResumeTemplates))
			require.Equal(t, http.StatusOK, r.post(t, body).Code)
			assert.Len(t, r.typed(), 1)
		})
	}
}

func TestLaunches_TitleFailureAndNoStoreDoNotFailTheRequest(t *testing.T) {
	r := newLcRig(t)
	r.titles.err = errors.New("boom")
	assert.Equal(t, http.StatusOK, r.post(t, r.req(map[string]any{"title": "x"})).Code)

	r2 := newLcRig(t)
	r2.mod.SetLaunchTitles(nil)
	assert.Equal(t, http.StatusOK, r2.post(t, r2.req(map[string]any{"title": "x"})).Code)
}

func TestLaunches_ResendWithAgentRunningDoesNotType(t *testing.T) {
	r := newLcRig(t)
	require.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	r.facts.always = true
	w := r.post(t, r.req(nil))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Equal(t, true, lcBody(t, w)["replayed"])
	assert.Len(t, r.typed(), 1, "no second line")
	assert.Equal(t, 1, r.sessions())
}

func TestLaunches_ResendWhileClaimHeldWaitsWithoutTyping(t *testing.T) {
	r := newLcRig(t)
	require.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	// the first launch's claim is still held (15 s TTL); the conversation is not up yet
	r.facts.need = 99
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusGatewayTimeout, w.Code, "the claim keeps it from typing; nothing appears, so it times out")
	assert.Len(t, r.typed(), 1, "no second line")
}

func TestLaunches_ResendAfterClaimExpiryTypesAgain(t *testing.T) {
	r := newLcRig(t)
	require.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	r.mod.claims.releaseKey(launchClaimKey(r.firstCode(t), launchInstance))
	r.facts.need = 2
	w := r.post(t, r.req(nil))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Len(t, r.typed(), 2, "the line went out again")
	assert.Equal(t, true, lcBody(t, w)["replayed"])
}

func (r *lcRig) firstCode(t *testing.T) string {
	t.Helper()
	s, err := r.fake.ListSessions(context.Background())
	require.NoError(t, err)
	require.Len(t, s, 1)
	c, err := EncodeSessionID(s[0].ID)
	require.NoError(t, err)
	return c
}

func TestLaunches_PaneBusyIs409BusyWithCodeAndNoTyping(t *testing.T) {
	r := newLcRig(t)
	require.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	r.mod.claims.releaseKey(launchClaimKey(r.firstCode(t), launchInstance))
	r.facts.need = 99
	r.fake.SetPaneCommand("$0:", "vim")
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusConflict, w.Code)
	b := lcBody(t, w)
	assert.Equal(t, "busy", b["error"])
	assert.Equal(t, r.firstCode(t), b["code"])
	assert.Len(t, r.typed(), 1, "nothing more typed")
	assert.False(t, r.mod.claims.held(launchClaimKey(r.firstCode(t), launchInstance)), "the claim is released")
}

func TestLaunches_ConcurrentSameIDCreatesOnceTypesOnce(t *testing.T) {
	r := newLcRig(t)
	r.mod.launchWait = 2 * time.Second
	var wg sync.WaitGroup
	codes := make([]int, 4)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = r.post(t, r.req(nil)).Code
		}()
	}
	wg.Wait()
	for _, c := range codes {
		assert.Equal(t, http.StatusOK, c)
	}
	assert.Equal(t, 1, r.sessions())
	assert.Len(t, r.typed(), 1)
}

func TestLaunches_SameIDDifferentParamsIs409AndDoesNotType(t *testing.T) {
	r := newLcRig(t)
	require.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	w := r.post(t, r.req(map[string]any{"model": "opus"}))
	assert.Equal(t, http.StatusConflict, w.Code)
	assert.Equal(t, "id_conflict", lcBody(t, w)["error"])
	assert.Len(t, r.typed(), 1, "nothing more typed")
}

func TestLaunches_NameTakenByAnotherIs500AndUntouched(t *testing.T) {
	r := newLcRig(t)
	r.fake.AddSession(lcName, "/x")
	r.fake.SetSessionTag(lcName, launchTagOption, "99999999-9999-4999-8999-999999999999:abcd")
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Equal(t, "name_taken", lcBody(t, w)["error"])
	assert.True(t, r.fake.HasSession(lcName), "not killed")
	assert.Empty(t, r.typed())
	assert.Empty(t, r.fake.KillIfInstanceCalls())
}

// listFailAfterCreate: new-session worked, the list after it did not (a stage after the tagged new-session).
func TestLaunches_CreateFailsAfterNewSession_IsCleanedAndResendSucceeds(t *testing.T) {
	r := newLcRig(t)
	r.mod.tmux = &listFailingExecutor{Executor: r.fake, err: errors.New("list down")}
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.False(t, r.fake.HasSession(lcName), "the half-made session is removed by id and generation")
	assert.Len(t, r.fake.KillIfInstanceCalls(), 1)

	r.mod.tmux = r.fake
	assert.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
}

type refusingKiller struct{ tmux.Executor }

func (refusingKiller) KillSessionIfInstance(string, string) (bool, error) { return false, nil }

func TestLaunches_CleanupRefusedOrFailedIs500WithTheSessionName(t *testing.T) {
	r := newLcRig(t)
	r.mod.tmux = &refusingKiller{&listFailingExecutor{Executor: r.fake, err: errors.New("list down")}}
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Equal(t, lcName, lcBody(t, w)["session"])

	r2 := newLcRig(t)
	r2.mod.tmux = &listFailingExecutor{Executor: r2.fake, err: errors.New("list down")}
	r2.fake.FailKillIfInstance = true
	w = r2.post(t, r2.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Equal(t, lcName, lcBody(t, w)["session"])
}

// A session of this id whose data row was never written (the daemon died half way through the create) is the id's session all
// the same: it is kept, never removed (someone may be working in it by now), and the launch goes on in it.
func TestLaunches_SessionWithoutItsDataRowIsKeptAndTheLaunchGoesOn(t *testing.T) {
	r := newLcRig(t)
	hash := launchParamsHash(launchesRequest{Cwd: r.dir, Kind: "fresh"})
	r.fake.AddSession(lcName, r.dir)
	r.fake.SetSessionTag(lcName, launchTagOption, lcID+":"+hash)
	w := r.post(t, r.req(nil))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Equal(t, true, lcBody(t, w)["replayed"])
	assert.Empty(t, r.fake.KillIfInstanceCalls())
	assert.Equal(t, 1, r.sessions())
	assert.Len(t, r.typed(), 1)
}

// One JSON value is the whole body: anything after it is a malformed request, and nothing is made for it.
func TestLaunches_TrailingContentIs400AndCreatesNothing(t *testing.T) {
	r := newLcRig(t)
	for _, tail := range []string{"{}", " x", "}"} {
		w := r.postRaw(mustJSON(r.req(nil))+tail, context.Background())
		assert.Equal(t, http.StatusBadRequest, w.Code, tail)
		assert.Equal(t, "bad_request", lcBody(t, w)["error"], tail)
	}
	assert.Zero(t, r.sessions())
}

func TestLaunches_SendFailureIs500WithCodeSessionStaysClaimReleasedResendTypes(t *testing.T) {
	r := newLcRig(t)
	r.fake.FailSendKeys = true
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	code := lcBody(t, w)["code"]
	assert.NotEmpty(t, code)
	assert.True(t, r.fake.HasSession(lcName))
	assert.False(t, r.mod.claims.held(launchClaimKey(r.firstCode(t), launchInstance)))
	assert.Empty(t, r.fake.KillIfInstanceCalls())

	r.fake.FailSendKeys = false
	assert.Equal(t, http.StatusOK, r.post(t, r.req(nil)).Code)
	assert.Len(t, r.typed(), 1)
}

func TestLaunches_TimeoutIs504WithCodeAndSessionStays(t *testing.T) {
	r := newLcRig(t)
	r.facts.fake = tmux.NewFakeExecutor() // never sees keys: the conversation never appears
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusGatewayTimeout, w.Code)
	b := lcBody(t, w)
	assert.Equal(t, "start_timeout", b["error"])
	assert.NotEmpty(t, b["code"])
	assert.True(t, r.fake.HasSession(lcName))
}

// A wait that ends without having been able to ask is not "the conversation did not start": 500 internal, not a timeout. An
// ask that fails a few times and then answers is still a launch that worked.
func TestLaunches_WaitThatCannotAskIs500NotATimeout(t *testing.T) {
	r := newLcRig(t)
	r.facts.errs = -1
	w := r.post(t, r.req(nil))
	assert.Equal(t, http.StatusInternalServerError, w.Code, w.Body.String())
	b := lcBody(t, w)
	assert.Equal(t, "internal", b["error"])
	assert.NotEmpty(t, b["code"])
	assert.True(t, r.fake.HasSession(lcName))

	r = newLcRig(t)
	r.facts.errs = 3
	w = r.post(t, r.req(nil))
	assert.Equal(t, http.StatusOK, w.Code, w.Body.String())
}

func TestLaunches_ClientGoneStopsTheWait(t *testing.T) {
	r := newLcRig(t)
	r.mod.launchWait = time.Minute // would hang the test if the context did not stop it
	r.facts.fake = tmux.NewFakeExecutor()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(30*time.Millisecond, cancel)
	start := time.Now()
	w := r.postRaw(mustJSON(r.req(nil)), ctx)
	assert.Less(t, time.Since(start), 5*time.Second)
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	body := lcBody(t, w) // the route's own error format, like every other error of it
	assert.Equal(t, "canceled", body["error"])
	assert.NotEmpty(t, body["code"])
	assert.True(t, r.fake.HasSession(lcName))
}

// A request queued behind another of the same id leaves when its client does: it holds nothing, makes nothing, and the lock's
// entry goes with the last one out.
func TestLaunches_QueuedRequestLeavesWithItsClient(t *testing.T) {
	r := newLcRig(t)
	unlock, ok := r.mod.launchLocks.lock(context.Background(), lcID) // an earlier request of this id, still at work
	require.True(t, ok)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	start := time.Now()
	w := r.postRaw(mustJSON(r.req(nil)), ctx)
	assert.Less(t, time.Since(start), 2*time.Second)
	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Equal(t, "canceled", lcBody(t, w)["error"])
	assert.Zero(t, r.sessions())
	assert.Len(t, r.mod.launchLocks.locks, 1, "only the holder's entry")
	unlock()
	assert.Empty(t, r.mod.launchLocks.locks)
}

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestLaunches_ResendKeepsTheNameTheConversationHasNow(t *testing.T) {
	r := newLcRig(t)
	body := r.req(map[string]any{"title": "first"})
	require.Equal(t, http.StatusOK, r.post(t, body).Code)
	r.titles.mu.Lock()
	r.titles.names["conv-1"] = "renamed by the user"
	r.titles.mu.Unlock()
	r.facts.always = true
	w := r.post(t, body)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Equal(t, true, lcBody(t, w)["replayed"])
	r.titles.mu.Lock()
	defer r.titles.mu.Unlock()
	assert.Equal(t, "renamed by the user", r.titles.names["conv-1"])
}

func TestLaunches_ResendNamesAConversationThatNeverHadAName(t *testing.T) {
	r := newLcRig(t)
	body := r.req(map[string]any{"title": "late"})
	require.Equal(t, http.StatusOK, r.post(t, body).Code)
	r.titles.mu.Lock()
	r.titles.names = nil // the first request never reached the title step
	r.titles.mu.Unlock()
	r.facts.always = true
	require.Equal(t, http.StatusOK, r.post(t, body).Code)
	r.titles.mu.Lock()
	defer r.titles.mu.Unlock()
	assert.Equal(t, "late", r.titles.names["conv-1"])
}
