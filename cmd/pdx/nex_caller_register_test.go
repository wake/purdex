package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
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

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/nex"
)

// callerClaude answers each turn with the same words.
const callerClaude = `#!/bin/sh
head -n 1 >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-fake","capabilities":[]}'
echo '{"type":"assistant","session_id":"sess-fake","message":{"role":"assistant","content":[{"type":"text","text":"forty-two"}]}}'
echo '{"type":"result","session_id":"sess-fake","subtype":"success","result":"forty-two"}'
cat >/dev/null
`

// callerDaemonConfig is a daemon with an engine that runs callerClaude, in a home of its own with a made-up login.
func callerDaemonConfig(t *testing.T) *config.Config {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	t.Setenv("HOME", home)
	t.Setenv("PATH", "/usr/bin:/bin")
	t.Setenv("TMUX", "")
	require.NoError(t, os.Mkdir(filepath.Join(home, ".claude"), 0o700))
	login := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"made-up","expiresAt":%d}}`, time.Now().Add(24*time.Hour).UnixMilli())
	require.NoError(t, os.WriteFile(filepath.Join(home, ".claude", ".credentials.json"), []byte(login), 0o600))
	claude := filepath.Join(home, "claude")
	require.NoError(t, os.WriteFile(claude, []byte(callerClaude), 0o755))
	root := filepath.Join(home, "work")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "chat"), 0o755))
	return &config.Config{HostID: "host1", DataDir: t.TempDir(), Token: "t", Nex: config.NexConfig{Enabled: true, RepoRoots: []string{root},
		ClaudeBin: claude, PathPrepend: []string{},
		Sandbox: config.NexSandboxConfig{MaxProfile: "trusted", DefaultProfile: "trusted", ExtraProfiles: []string{"confined"}}}}
}

// callerDaemonMux is the daemon's modules with the real engine, which is kept from this machine's keychain: the daemon's own
// registration would not do that, so the nex module is added here.
func callerDaemonMux(t *testing.T, cfg *config.Config) (*core.Core, *http.ServeMux) {
	t.Helper()
	cfg.Nex.Enabled = false
	c := core.New(core.CoreDeps{Config: cfg})
	require.NoError(t, registerServeModules(c, nil, nil))
	cfg.Nex.Enabled = true
	m := nex.New().WithoutHostKeychain()
	c.AddModule(m)
	require.NoError(t, c.InitModules())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		assert.NoError(t, m.Stop(ctx))
		assert.NoError(t, m.Close())
	})
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	c.RegisterRoutes(mux)
	return c, mux
}

// It is announced only when a caller could be served: with an engine, and with the callers' database.
func TestNexCallersCapability(t *testing.T) {
	announced := func(adjust func(*config.Config)) (ready, callers bool) {
		cfg := callerDaemonConfig(t)
		adjust(cfg)
		c, _ := callerDaemonMux(t, cfg)
		rec := callWith(t, c, "GET", "/api/info", "t", nil)
		require.Equal(t, 200, rec.Code)
		var info struct {
			Nex          struct{ Ready bool }
			Capabilities []string
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &info))
		for _, name := range info.Capabilities {
			callers = callers || name == "nex.callers.v1"
		}
		return info.Nex.Ready, callers
	}
	is := func(want [2]bool, adjust func(*config.Config), why string) {
		t.Helper()
		ready, callers := announced(adjust)
		assert.Equal(t, want, [2]bool{ready, callers}, why)
	}
	is([2]bool{true, true}, func(*config.Config) {}, "")
	is([2]bool{true, false}, func(cfg *config.Config) {
		require.NoError(t, os.Mkdir(filepath.Join(cfg.DataDir, "nex_callers.db"), 0o700))
	}, "no database")
	is([2]bool{false, false}, func(cfg *config.Config) {
		require.NoError(t, os.WriteFile(filepath.Join(cfg.DataDir, "nex"), nil, 0o600)) // where its directory goes
	}, "no engine")
}

// logText collects what the daemon and the engine log.
type logText struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logText) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logText) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A back end's whole way, as docs/nex-callers.md has it, over TCP through the daemon's own chain to the real engine. Nothing of it is left
// where it does not belong: not the token nor what was asked in the log, a refusal or the callers' database (T16).
func TestNexCaller_EndToEnd(t *testing.T) {
	logged := &logText{}
	log.SetOutput(logged)
	defer log.SetOutput(os.Stderr)
	cfg := callerDaemonConfig(t)
	c, mux := callerDaemonMux(t, cfg)
	srv := httptest.NewServer(newOuterHandler(c, mux, mux, []string{"127.0.0.1"}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	open := func(method, path, bearer, lastEvent, body string) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, srv.URL+path, strings.NewReader(body))
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+bearer)
		if lastEvent != "" {
			req.Header.Set("Last-Event-ID", lastEvent)
		}
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		return resp
	}
	var refused strings.Builder
	do := func(want int, method, path, bearer, body string) map[string]any {
		t.Helper()
		resp := open(method, path, bearer, "", body)
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		if resp.StatusCode/100 != 2 {
			refused.Write(raw)
		}
		require.Equal(t, want, resp.StatusCode, "%s %s: %s", method, path, raw)
		if want == 401 { // plain text, and no more than that
			require.Equal(t, "unauthorized\n", string(raw))
			return nil
		}
		var out map[string]any
		require.NoError(t, json.Unmarshal(raw, &out), "%s", raw)
		return out
	}

	dir := filepath.Join(cfg.Nex.RepoRoots[0], "chat")
	made := do(201, "POST", "/api/nex-callers", "t", `{"name":"chat","dir":"`+dir+`","models":["haiku"],"efforts":["low"]}`)
	token, callerID := made["token"].(string), made["id"].(string)
	const executions = "/api/nex/v1/executions"
	create := func(extra string) string {
		return `{"provider":"claude","sandbox_profile":"confined","model":"haiku","effort":"low","mounts":[{"path":"` + dir +
			`","role":"cwd"}],"brief":"MARK-brief","title":"MARK-title","labels":{"msg":"MARK-label"}` + extra + `}`
	}
	do(400, "POST", executions, token, create(`,"MARK-field":1`))
	do(403, "GET", "/api/sessions?q=MARK-query", token, "")

	id := do(200, "POST", executions, token, create(""))["id"].(string)
	seen := do(200, "POST", executions+"/"+id+"/attach", token, `{"mode":"observe"}`)
	if seen["state"] != "idle" { // it may be over already
		// wait on the stream, from where the observation ended
		resp := open("GET", "/api/nex/v1/events?execution_id="+id, token, fmt.Sprintf("%.0f", seen["cursor"]), "")
		defer resp.Body.Close()
		require.Equal(t, 200, resp.StatusCode)
		idle := false
		for lines := bufio.NewScanner(resp.Body); !idle && lines.Scan(); {
			idle = strings.HasPrefix(lines.Text(), "data: ") && strings.Contains(lines.Text(), `"to":"idle"`)
		}
		require.True(t, idle, "the stream ended first")
	}
	assert.Equal(t, "idle", do(200, "GET", executions+"/"+id, token, "")["state"])
	items := do(200, "GET", executions+"/"+id+"/events?kind=result", token, "")["items"].([]any)
	require.Len(t, items, 1)
	assert.Equal(t, "forty-two", items[0].(map[string]any)["payload"].(map[string]any)["result"])
	found := do(200, "GET", executions+"?label.msg=MARK-label", token, "")["items"].([]any)
	require.Len(t, found, 1)
	assert.Equal(t, id, found[0].(map[string]any)["id"])

	lease := do(200, "POST", executions+"/"+id+"/attach", token, `{"mode":"control"}`)["lease_id"].(string)
	do(200, "POST", executions+"/"+id+"/terminate", token, `{"lease_id":"`+lease+`"}`)
	do(200, "POST", executions+"/"+id+"/archive", token, `{"archived":true}`)
	assert.Equal(t, "terminated", do(200, "GET", executions+"/"+id, token, "")["state"])
	assert.Empty(t, do(200, "GET", executions, token, "")["items"])
	do(409, "POST", executions+"/"+id+"/messages", token, `{"lease_id":"`+lease+`","text":"MARK-text"}`)

	assert.Equal(t, true, do(200, "DELETE", "/api/nex-callers/"+callerID, "t", "")["revoked"])
	do(401, "GET", executions+"/"+id, token, "")

	var actions []string
	for _, e := range do(200, "GET", "/api/nex-callers/"+callerID+"/audit", "t", "")["items"].([]any) {
		actions = append(actions, e.(map[string]any)["action"].(string))
	}
	assert.Contains(t, actions, "create")
	assert.Contains(t, logged.String(), callerID, "the log is not caught")
	files, err := filepath.Glob(filepath.Join(cfg.DataDir, "nex_callers.db*"))
	require.NoError(t, err)
	require.NotEmpty(t, files)
	kept := map[string]string{"the log": logged.String(), "a refusal": refused.String()}
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		kept[f] = string(b)
	}
	for where, text := range kept {
		assert.False(t, strings.Contains(text, token), "the token is in %s", where) // not Contains, which would print it
		assert.False(t, strings.Contains(text, "MARK-"), "what was asked is in %s", where)
	}
}
