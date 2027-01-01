package nex

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// callersFixture is an initialised module whose data dir and service root are both inside its repo root, so that a refusal of
// either is not just "outside the roots".
type callersFixture struct {
	m                          *Module
	mux                        *http.ServeMux
	root, serviceRoot, dataDir string
	rootLink, dataLink         string // what the config names: symlinks to root and dataDir
	assembled                  fakeAssembleRecord
	logs                       strings.Builder
}

func newCallersFixture(t *testing.T, engineErr error) *callersFixture {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", launchdPath)
	cfg := baseConfig(t)
	root, err := filepath.EvalSymlinks(cfg.Nex.RepoRoots[0]) // no symlinks but those made here and by a test
	require.NoError(t, err)
	f := &callersFixture{m: New(), mux: http.NewServeMux(), root: root}
	f.serviceRoot, f.dataDir = filepath.Join(f.root, "service"), filepath.Join(f.root, "daemon", "data")
	require.NoError(t, os.MkdirAll(f.serviceRoot, 0o755))
	require.NoError(t, os.MkdirAll(f.dataDir, 0o755))
	links := t.TempDir()
	f.rootLink, f.dataLink = filepath.Join(links, "root"), filepath.Join(links, "data")
	require.NoError(t, os.Symlink(f.root, f.rootLink))
	require.NoError(t, os.Symlink(f.dataDir, f.dataLink))
	cfg.DataDir, cfg.Nex.RepoRoots, cfg.Nex.ServiceRoots = f.dataLink, []string{f.rootLink}, []string{f.serviceRoot}
	var mu sync.Mutex
	f.m.logf = func(format string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		fmt.Fprintf(&f.logs, format+"\n", a...)
	}
	f.m.assemble = newFakeAssemble(&f.assembled, noopEngine(), engineErr)
	require.NoError(t, f.m.Init(newTestCore(&cfg)))
	t.Cleanup(func() { f.m.Close() })
	f.m.RegisterRoutes(f.mux)
	return f
}

func (f *callersFixture) do(ctx context.Context, method, path, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)).WithContext(ctx))
	return rec
}

var adminCtx = devices.WithAdmin(context.Background())

// createBody is a good request for a directory made for it, with the given members replaced (nil removes one).
func (f *callersFixture) createBody(t *testing.T, name string, with map[string]any) string {
	t.Helper()
	dir := filepath.Join(f.root, "w-"+name)
	require.NoError(t, os.MkdirAll(dir, 0o755))
	body := map[string]any{"name": name, "dir": dir, "models": []string{"haiku"}, "efforts": []string{"low"}}
	for k, v := range with {
		body[k] = v
		if v == nil {
			delete(body, k)
		}
	}
	b, err := json.Marshal(body)
	require.NoError(t, err)
	return string(b)
}

func (f *callersFixture) create(t *testing.T, name string) (id, token string) {
	t.Helper()
	rec := f.do(adminCtx, "POST", "/api/nex-callers", f.createBody(t, name, nil))
	require.Equal(t, http.StatusCreated, rec.Code, "error %s", errorOf(rec))
	var got struct{ ID, Token string }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	return got.ID, got.Token
}

func errorOf(rec *httptest.ResponseRecorder) string {
	var e struct{ Error string }
	_ = json.Unmarshal(rec.Body.Bytes(), &e)
	return e.Error
}

func TestCallersAdmin_AdminOnly(t *testing.T) {
	f := newCallersFixture(t, nil)
	id, _ := f.create(t, "kept")
	bg := context.Background()
	for who, ctx := range map[string]context.Context{
		"a device": devices.WithPrincipal(bg, devices.Principal{ID: "d_0123456789ab"}),
		"a caller": nexcallers.WithPrincipal(bg, nexcallers.Principal{ID: id, Name: "kept"}),
		"nobody":   bg,
	} {
		for _, r := range [][2]string{{"POST", "/api/nex-callers"}, {"GET", "/api/nex-callers"}, {"DELETE", "/api/nex-callers/" + id}, {"GET", "/api/nex-callers/" + id + "/audit"}} {
			rec := f.do(ctx, r[0], r[1], f.createBody(t, "new", nil))
			assert.Equal(t, http.StatusForbidden, rec.Code, "%s %s", who, r)
			assert.Equal(t, "admin_only", errorOf(rec), "%s %s", who, r)
		}
	}
	all, err := f.m.callers.List()
	require.NoError(t, err)
	if assert.Len(t, all, 1) {
		assert.Zero(t, all[0].RevokedAt)
	}
}

// A ticket the admin made carries the admin mark through the real authentication, on a request shaped like a handshake.
func TestCallersAdmin_AdminTicket(t *testing.T) {
	f := newCallersFixture(t, nil)
	id, _ := f.create(t, "chat")
	tickets := core.NewTicketStore()
	h := middleware.TokenAuthWith(func() string { return "admin-token" }, tickets, nil)(f.mux)
	ticket, err := tickets.GenerateFor(devices.Caller{Admin: true})
	require.NoError(t, err)
	r := httptest.NewRequest("GET", "/api/nex-callers?ticket="+ticket, nil)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Sec-WebSocket-Version", "13")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, "admin_only", errorOf(rec))
	assert.NotContains(t, rec.Body.String(), id)
}

func TestCallersAdmin_TokenOnce(t *testing.T) {
	f := newCallersFixture(t, nil)
	rec := f.do(adminCtx, "POST", "/api/nex-callers", f.createBody(t, "chat", map[string]any{"writable_paths": []string{"notes.md"}}))
	require.Equal(t, http.StatusCreated, rec.Code)
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	var got map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	token, _ := got["token"].(string)
	id, _ := got["id"].(string)
	require.True(t, nexcallers.IsToken(token), "a token of %d bytes", len(token))
	dir, err := filepath.EvalSymlinks(filepath.Join(f.root, "w-chat"))
	require.NoError(t, err)
	delete(got, "token")
	delete(got, "id")
	assert.NotZero(t, got["created_at"])
	delete(got, "created_at")
	assert.Equal(t, map[string]any{"name": "chat", "dir": dir, "models": []any{"haiku"}, "efforts": []any{"low"}, "writable_paths": []any{"notes.md"},
		"max_running": 2.0, "max_turns_per_hour": 30.0, "max_turn_seconds": 300.0}, got)

	list := f.do(adminCtx, "GET", "/api/nex-callers", "")
	require.Equal(t, http.StatusOK, list.Code)
	assert.Equal(t, "no-store", list.Header().Get("Cache-Control"))
	require.Contains(t, list.Body.String(), id)
	require.Contains(t, f.logs.String(), id)
	assert.NotContains(t, f.logs.String(), "created for", "the log has no directory")
	hash := nexcallers.Hash(token)
	for where, text := range map[string]string{"the list": list.Body.String(), "the log": f.logs.String()} {
		if strings.Contains(text, strings.TrimPrefix(token, nexcallers.TokenPrefix)) || strings.Contains(text, hex.EncodeToString(hash[:])) {
			t.Errorf("the token or its hash is in %s", where)
		}
		assert.NotContains(t, where+text, `"token`)
	}
}

func TestCallersAdmin_Validation(t *testing.T) {
	f := newCallersFixture(t, nil)
	f.create(t, "taken")
	taken := filepath.Join(f.root, "w-taken")
	for name, c := range map[string]struct {
		with   map[string]any
		status int
		code   string
	}{
		"upper case name":     {map[string]any{"name": "Chat"}, 400, "bad_request"},
		"underscore in name":  {map[string]any{"name": "a_b"}, 400, "bad_request"},
		"33 characters":       {map[string]any{"name": strings.Repeat("a", 33)}, 400, "bad_request"},
		"name starts with -":  {map[string]any{"name": "-a"}, 400, "bad_request"},
		"no name":             {map[string]any{"name": nil}, 400, "bad_request"},
		"unknown member":      {map[string]any{"max_runing": 1}, 400, "bad_request"},
		"no models":           {map[string]any{"models": nil}, 400, "bad_request"},
		"no efforts":          {map[string]any{"efforts": []string{}}, 400, "bad_request"},
		"blank model":         {map[string]any{"models": []string{"haiku", ""}}, 400, "bad_request"},
		"a flag as a model":   {map[string]any{"models": []string{"--resume"}}, 400, "bad_request"},
		"space in an effort":  {map[string]any{"efforts": []string{"low high"}}, 400, "bad_request"},
		"control character":   {map[string]any{"models": []string{"hai\x00ku"}}, 400, "bad_request"},
		"zero running":        {map[string]any{"max_running": 0}, 400, "bad_request"},
		"negative turns":      {map[string]any{"max_turns_per_hour": -1}, 400, "bad_request"},
		"zero seconds":        {map[string]any{"max_turn_seconds": 0}, 400, "bad_request"},
		"null running":        {map[string]any{"max_running": json.RawMessage("null")}, 400, "bad_request"},
		"null turns":          {map[string]any{"max_turns_per_hour": json.RawMessage("null")}, 400, "bad_request"},
		"null seconds":        {map[string]any{"max_turn_seconds": json.RawMessage("null")}, 400, "bad_request"},
		"fraction":            {map[string]any{"max_running": 1.5}, 400, "bad_request"},
		"protected file":      {map[string]any{"writable_paths": []string{"CLAUDE.md"}}, 400, "bad_request"},
		"protected config":    {map[string]any{"writable_paths": []string{".mcp.json"}}, 400, "bad_request"},
		"unclean path":        {map[string]any{"writable_paths": []string{"./a.md"}}, 400, "bad_request"},
		"directory not there": {map[string]any{"dir": filepath.Join(f.root, "no")}, 400, "dir_not_allowed"},
		"name in use":         {map[string]any{"name": "taken"}, 409, "name_in_use"},
		"directory in use":    {map[string]any{"dir": taken}, 409, "dir_overlaps"},
	} {
		rec := f.do(adminCtx, "POST", "/api/nex-callers", f.createBody(t, "fresh", c.with))
		assert.Equal(t, c.status, rec.Code, name)
		assert.Equal(t, c.code, errorOf(rec), name)
	}
	good := f.createBody(t, "fresh", nil)
	for name, body := range map[string]string{"empty": "", "null": "null", "an array": "[]", "two objects": good + good, "trailing text": good + "x"} {
		assert.Equal(t, http.StatusBadRequest, f.do(adminCtx, "POST", "/api/nex-callers", body).Code, name)
	}
	assert.Equal(t, http.StatusRequestEntityTooLarge, f.do(adminCtx, "POST", "/api/nex-callers", strings.Repeat(" ", 8<<10)+good).Code)
	all, err := f.m.callers.List()
	require.NoError(t, err)
	assert.Len(t, all, 1, "a refused request left a row")
}

func TestCallersAdmin_Revoke(t *testing.T) {
	f := newCallersFixture(t, nil)
	id, token := f.create(t, "chat")
	for _, want := range []string{`{"revoked":true,"stopped":[],"failed":[],"pending":false,"engine":false}`,
		`{"revoked":false,"stopped":[],"failed":[],"pending":false,"engine":false}`} {
		rec := f.do(adminCtx, "DELETE", "/api/nex-callers/"+id, "")
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.JSONEq(t, want, rec.Body.String())
	}
	_, ok := f.m.callers.Authenticate(token)
	assert.False(t, ok)
	for _, bad := range []string{"nc_000000000000", "x"} {
		rec := f.do(adminCtx, "DELETE", "/api/nex-callers/"+bad, "")
		assert.Equal(t, http.StatusNotFound, rec.Code, bad)
		assert.Equal(t, "caller_not_found", errorOf(rec), bad)
	}
}

// Without an engine there is nothing to delegate to, but a leaked token must still be revocable.
func TestCallersAdmin_EngineDown(t *testing.T) {
	f := newCallersFixture(t, errors.New("boom"))
	id, _ := f.create(t, "chat")
	assert.Contains(t, f.do(adminCtx, "GET", "/api/nex-callers", "").Body.String(), id)
	assert.JSONEq(t, `{"revoked":true,"stopped":[],"failed":[],"pending":false,"engine":false}`, f.do(adminCtx, "DELETE", "/api/nex-callers/"+id, "").Body.String())
}

func TestCallersAdmin_StoreDown(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", launchdPath)
	cfg := baseConfig(t)
	require.NoError(t, os.Mkdir(filepath.Join(cfg.DataDir, "nex_callers.db"), 0o755)) // a directory is in the way
	f := &callersFixture{m: New(), mux: http.NewServeMux()}
	f.m.logf = discardLogf
	f.m.assemble = newFakeAssemble(&fakeAssembleRecord{}, noopEngine(), nil)
	require.NoError(t, f.m.Init(newTestCore(&cfg)))
	require.NoError(t, f.m.initErr, "the engine does not need this file")
	f.m.RegisterRoutes(f.mux)
	for _, r := range [][2]string{{"POST", "/api/nex-callers"}, {"GET", "/api/nex-callers"}, {"DELETE", "/api/nex-callers/nc_000000000000"}} {
		rec := f.do(adminCtx, r[0], r[1], "{}")
		assert.Equal(t, http.StatusServiceUnavailable, rec.Code, r)
		assert.Equal(t, "nex_callers_unavailable", errorOf(rec), r)
	}
	require.NoError(t, f.m.Close())
}

func TestCallersAdmin_Audit(t *testing.T) {
	f := newCallersFixture(t, nil)
	now := time.UnixMilli(1_800_000_000_000)
	f.m.callerNow = func() time.Time { return now }
	id, _ := f.create(t, "chat")
	other, _ := f.create(t, "other")
	now = now.Add(time.Second)
	require.NoError(t, f.m.callers.Record(callerdb.Entry{CallerID: id, CallerName: "chat", Action: "create", ExecutionID: "x1", Status: 429, Code: "caller_busy"}))
	get := func(id, query string) *httptest.ResponseRecorder {
		return f.do(adminCtx, "GET", "/api/nex-callers/"+id+"/audit"+query, "")
	}
	newest := fmt.Sprintf(`{"id":3,"at":%d,"action":"create","execution_id":"x1","status":429,"code":"caller_busy","dropped":0}`, now.UnixMilli())
	oldest := fmt.Sprintf(`{"id":1,"at":%d,"action":"caller_create","execution_id":"","status":201,"code":"","dropped":0}`, now.Add(-time.Second).UnixMilli())
	for query, want := range map[string]string{
		"":                  `{"items":[` + newest + `,` + oldest + `],"more":false}`,
		"?limit=1":          `{"items":[` + newest + `],"more":true}`,
		"?limit=1&before=3": `{"items":[` + oldest + `],"more":false}`,
		"?before=1":         `{"items":[],"more":false}`,
	} {
		rec := get(id, query)
		assert.Equal(t, 200, rec.Code, query)
		assert.JSONEq(t, want, rec.Body.String(), query)
		assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	}
	assert.NotContains(t, get(other, "").Body.String(), "x1")
	for _, query := range []string{"?limit=0", "?limit=501", "?limit=x", "?before=-1", "?limit=1&limit=2", "?caller=x", "?limit=", "?before=%ZZ"} {
		rec := get(id, query)
		assert.Equal(t, 400, rec.Code, query)
		assert.Equal(t, "bad_query", errorOf(rec), query)
	}
	rec := get(otherID, "")
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "caller_not_found", errorOf(rec))
	require.NoError(t, f.m.callers.Close())
	assert.Equal(t, 500, get(id, "").Code)
}
