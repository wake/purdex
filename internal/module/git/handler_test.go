package git

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/module/agent"
)

const sid = "01234567-89ab-4cde-8f01-234567890abc"

type fakePanes struct {
	owners []agent.PaneOwner
	err    error
}

func (f fakePanes) ConfirmedOwners(context.Context, string) ([]agent.PaneOwner, error) {
	return f.owners, f.err
}

type fakeWorker struct {
	o     convfeed.ExecOwner
	ok    bool
	err   error
	calls int
}

func (f *fakeWorker) LiveWorker(context.Context, string) (convfeed.ExecOwner, bool, error) {
	f.calls++
	return f.o, f.ok, f.err
}

func newModule(panes fakePanes, w *fakeWorker) *Module {
	m := New()
	m.panes, m.workers = panes, w
	m.tea.bin = "/nonexistent/tea" // never the real one on PATH
	return m
}

func (m *Module) do(ctx context.Context, path string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", path, nil).WithContext(ctx))
	return rec
}

func (m *Module) get(path string) *httptest.ResponseRecorder { return m.do(context.Background(), path) }

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b map[string]string
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b["error"]
}

func repoWithChange(t *testing.T) string {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	write(t, d, "a", "2\n")
	return d
}

const base = "/api/conversations/claude/" + sid + "/git/"

func TestHandler_ErrorsAndNoGitBeforeValidation(t *testing.T) {
	d := repoWithChange(t)
	plain := t.TempDir()
	unborn := newRepo(t)
	live := func(cwd string) *Module {
		return newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: cwd}}}, &fakeWorker{})
	}
	cases := []struct {
		name   string
		m      *Module
		path   string
		status int
		code   string
		noGit  bool // must not start any git
	}{
		{"provider", live(d), "/api/conversations/codex/" + sid + "/git/status", 404, "provider_unsupported", true},
		{"session id", live(d), "/api/conversations/claude/NOPE/git/status", 400, "bad_session_id", true},
		{"scope", live(d), base + "status?scope=wat", 400, "bad_scope", true},
		{"not live", newModule(fakePanes{}, &fakeWorker{}), base + "status", 404, "session_not_live", true},
		{"not live (worktrees)", newModule(fakePanes{}, &fakeWorker{}), base + "worktrees", 404, "session_not_live", true},
		{"terminal lookup failed", newModule(fakePanes{err: errors.New("tmux")}, &fakeWorker{o: convfeed.ExecOwner{Live: true, Cwd: d}, ok: true}), base + "status", 503, "owner_lookup_failed", true},
		{"worker lookup failed", newModule(fakePanes{}, &fakeWorker{err: errors.New("db")}), base + "status", 503, "owner_lookup_failed", true},
		{"not a repo", live(plain), base + "status", 404, "not_a_repo", false},
		{"no base", live(unborn), base + "status?scope=base", 409, "no_base", false},
		{"no git", func() *Module { m := live(d); m.r = runner{git: filepath.Join(t.TempDir(), "absent")}; return m }(), base + "status", 503, "git_unavailable", false},
		{"git failed", func() *Module {
			m := live(d)
			m.r = fakeGit(t, `case "$*" in *rev-parse*) exec git "$@";; *config*) exit 1;; *) echo SECRET-STDERR >&2; exit 5;; esac`)
			return m
		}(), base + "status", 500, "git_failed", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			before := gitForks()
			rec := c.m.get(c.path)
			assert.Equal(t, c.status, rec.Code, rec.Body.String())
			assert.Equal(t, c.code, errCode(t, rec))
			assert.NotContains(t, rec.Body.String(), "SECRET")
			if c.noGit {
				assert.Equal(t, before, gitForks())
			}
		})
	}
}

func TestHandler_OwnerChoice(t *testing.T) {
	older, newer, viaWorker := repoWithChange(t), repoWithChange(t), repoWithChange(t)
	root := func(m *Module) string {
		rec := m.get(base + "status")
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var st Status
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &st))
		return st.Root
	}
	w := &fakeWorker{o: convfeed.ExecOwner{Live: true, Cwd: viaWorker}, ok: true}
	assert.Equal(t, newer, root(newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: older, LastSeenAt: 1}, {Cwd: newer, LastSeenAt: 9}, {Cwd: older, LastSeenAt: 5}}}, w)))
	assert.Zero(t, w.calls, "a terminal answered: the worker is not asked")
	assert.Equal(t, viaWorker, root(newModule(fakePanes{}, w)))
}

func TestHandler_StatusAndWorktreesBodies(t *testing.T) {
	d := repoWithChange(t)
	m := newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}, &fakeWorker{})
	rec := m.get(base + "status")
	require.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `[{"path":"a","status":"modified","added":1,"removed":1}]`, string(jsonField(t, rec, "files")))
	rec = m.get(base + "worktrees")
	require.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `[{"path":"`+d+`","branch":"main","current":true,"locked":false,"changed":1}]`, string(jsonField(t, rec, "worktrees")))
}

func jsonField(t *testing.T, rec *httptest.ResponseRecorder, name string) json.RawMessage {
	var b map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b[name]
}

// slowGit makes every git take d, so a second request can arrive while the first is still running.
func slowGit(t *testing.T, d string) runner {
	return fakeGit(t, "sleep "+d+"\nexec git \"$@\"")
}

func TestHandler_SameStatusIsSharedAndSurvivesTheFirstCaller(t *testing.T) {
	d := repoWithChange(t)
	panes := fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}
	one := newModule(panes, &fakeWorker{})
	f0 := gitForks()
	require.Equal(t, 200, one.get(base+"status").Code)
	perStatus := gitForks() - f0

	m := newModule(panes, &fakeWorker{})
	m.r = slowGit(t, "0.1")
	f0 = gitForks()
	ctx1, cancel1 := context.WithCancel(context.Background())
	var rec1, rec2 *httptest.ResponseRecorder
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); rec1 = m.do(ctx1, base+"status") }()
	time.Sleep(150 * time.Millisecond)
	go func() { defer wg.Done(); rec2 = m.get(base + "status") }()
	time.Sleep(100 * time.Millisecond)
	cancel1() // the first caller leaves while the status is still being worked out
	wg.Wait()
	assert.Equal(t, 200, rec2.Code, rec2.Body.String())
	assert.Empty(t, rec1.Body.String())
	assert.Equal(t, perStatus, gitForks()-f0, "two identical requests run one set of git")
}

func TestHandler_BusyWhenBothSlotsAreTaken(t *testing.T) {
	d := repoWithChange(t)
	m := newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}, &fakeWorker{})
	m.slotWait = 50 * time.Millisecond
	for range maxRequests {
		m.sem <- struct{}{}
	}
	rec := m.get(base + "worktrees")
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "busy", errCode(t, rec))
	rec = m.get(base + "status")
	assert.Equal(t, "busy", errCode(t, rec))
}

func TestHandler_DeadlineCoversAllTheGitsOfARequest(t *testing.T) {
	d := repoWithChange(t)
	m := newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}, &fakeWorker{})
	m.r = slowGit(t, "0.15") // each git is quick enough, the status as a whole is not
	m.timeout = 400 * time.Millisecond
	rec := m.get(base + "status")
	assert.Equal(t, 504, rec.Code, rec.Body.String())
	assert.Equal(t, "git_timeout", errCode(t, rec))
}
