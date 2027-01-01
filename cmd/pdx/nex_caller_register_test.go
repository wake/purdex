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
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/nex"
)

// callerClaude answers each turn with the same words, once there is a line in the pipe next to it.
const callerClaude = `#!/bin/sh
head -n 1 >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-fake","capabilities":[]}'
head -n 1 "$(dirname "$0")/go" >/dev/null
echo '{"type":"assistant","session_id":"sess-fake","message":{"role":"assistant","content":[{"type":"text","text":"forty-two"}]}}'
echo '{"type":"result","session_id":"sess-fake","subtype":"success","result":"forty-two"}'
echo '{"type":"result","session_id":"sess-fake","parent_tool_use_id":"toolu_1","subtype":"success","result":"a subagent'"'"'s"}'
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
	t.Setenv("TMUX_TMPDIR", home) // should there be a tmux on that PATH
	require.NoError(t, os.Mkdir(filepath.Join(home, ".claude"), 0o700))
	login := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"made-up","expiresAt":%d}}`, time.Now().Add(24*time.Hour).UnixMilli())
	require.NoError(t, os.WriteFile(filepath.Join(home, ".claude", ".credentials.json"), []byte(login), 0o600))
	require.NoError(t, syscall.Mkfifo(filepath.Join(home, "go"), 0o600))
	claude := filepath.Join(home, "claude")
	require.NoError(t, os.WriteFile(claude, []byte(callerClaude), 0o755))
	root := filepath.Join(home, "work")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "chat"), 0o755))
	return &config.Config{HostID: "host1", DataDir: t.TempDir(), Token: "t", Nex: config.NexConfig{Enabled: true, RepoRoots: []string{root},
		ClaudeBin: claude, PathPrepend: []string{},
		Sandbox: config.NexSandboxConfig{MaxProfile: "trusted", DefaultProfile: "trusted", ExtraProfiles: []string{"confined"}}}}
}

// callerDaemonMux is the daemon's modules with the real engine, which is kept from this machine's keychain: the daemon's own
// registration would not do that, so the nex module is added here. shutdown ends it all, and comes by itself after the test.
func callerDaemonMux(t *testing.T, cfg *config.Config) (c *core.Core, mux *http.ServeMux, shutdown func()) {
	t.Helper()
	cfg.Nex.Enabled = false
	c = core.New(core.CoreDeps{Config: cfg})
	require.NoError(t, registerServeModules(c, nil, nil))
	cfg.Nex.Enabled = true
	m := nex.New().WithoutHostKeychain()
	c.AddModule(m)
	shutdown = sync.OnceFunc(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		assert.NoError(t, m.Stop(ctx)) // no other module has been started
		assert.NoError(t, c.CloseModules())
	})
	t.Cleanup(shutdown)
	require.NoError(t, c.InitModules())
	mux = http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	c.RegisterRoutes(mux)
	return c, mux, shutdown
}

// It is announced only when a caller could be served: with an engine, and with the callers' database.
func TestNexCallersCapability(t *testing.T) {
	announced := func(adjust func(*config.Config)) (ready, callers bool) {
		cfg := callerDaemonConfig(t)
		adjust(cfg)
		c, _, _ := callerDaemonMux(t, cfg)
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
	before := log.Writer()
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(before) })
	cfg := callerDaemonConfig(t)
	c, mux, shutdown := callerDaemonMux(t, cfg)
	pipe, err := os.OpenFile(filepath.Join(filepath.Dir(cfg.Nex.ClaudeBin), "go"), os.O_RDWR, 0) // for both, so that it does not wait for claude
	require.NoError(t, err)
	defer pipe.Close()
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
	create := func(label, extra string) string {
		return `{"provider":"claude","sandbox_profile":"confined","model":"haiku","effort":"low","mounts":[{"path":"` + dir +
			`","role":"cwd"}],"brief":"MARK-brief","title":"MARK-title","labels":{"` + label + `":"MARK-label"}` + extra + `}`
	}
	do(400, "POST", executions, token, create("msg", `,"MARK-field":1`))
	tooLong := do(400, "POST", executions, token, create("MARK-"+strings.Repeat("x", 64), "")) // the engine's refusal, which has the label in it
	assert.Equal(t, map[string]any{"error": "invalid_labels", "code": "invalid_labels"}, tooLong)
	do(403, "GET", "/api/sessions?q=MARK-query", token, "")

	// finish lets the turn that runs end, and follows the stream from cursor until the execution is idle
	finish := func(id string, cursor any) {
		t.Helper()
		resp := open("GET", "/api/nex/v1/events?execution_id="+id, token, fmt.Sprintf("%.0f", cursor), "")
		defer resp.Body.Close()
		require.Equal(t, 200, resp.StatusCode)
		assert.Equal(t, "running", do(200, "GET", executions+"/"+id, token, "")["state"])
		_, err := pipe.WriteString("go\n")
		require.NoError(t, err)
		kind := ""
		for lines := bufio.NewScanner(resp.Body); lines.Scan(); {
			if k, ok := strings.CutPrefix(lines.Text(), "event: "); ok {
				kind = k
			}
			if kind == "execution.state_changed" && strings.Contains(lines.Text(), `"to":"idle"`) {
				return
			}
		}
		require.Fail(t, "the stream ended first")
	}
	// answer is the result of a turn: the last one before the turn's end, and after the end of the one before. "" is the first turn.
	answer := func(id string, after any, turnID string) string {
		t.Helper()
		page := do(200, "GET", fmt.Sprintf("%s/%s/events?kind=result&kind=execution.terminal&after=%.0f", executions, id, after), token, "")
		assert.Zero(t, page["next_cursor"])
		result, subagent := "", false
		for _, item := range page["items"].([]any) {
			payload := item.(map[string]any)["payload"].(map[string]any)
			switch {
			case item.(map[string]any)["kind"] == "result":
				if payload["parent_tool_use_id"] != nil {
					subagent = true
					continue
				}
				result = payload["result"].(string)
			case turnID == "" || payload["turn_id"] == turnID:
				assert.Equal(t, "final_response", payload["reason"])
				assert.True(t, subagent, "there was one to leave out")
				return result
			default:
				result = ""
			}
		}
		require.Fail(t, "the turn has no end")
		return ""
	}

	id := do(200, "POST", executions, token, create("msg", ""))["id"].(string)
	finish(id, do(200, "POST", executions+"/"+id+"/attach", token, `{"mode":"observe"}`)["cursor"])
	assert.Equal(t, "forty-two", answer(id, 0.0, ""))
	found := do(200, "GET", executions+"?label.msg=MARK-label", token, "")["items"].([]any)
	require.Len(t, found, 1)
	assert.Equal(t, id, found[0].(map[string]any)["id"])

	cursor := do(200, "POST", executions+"/"+id+"/attach", token, `{"mode":"observe"}`)["cursor"]
	lease := do(200, "POST", executions+"/"+id+"/attach", token, `{"mode":"control"}`)["lease_id"].(string)
	// claude goes on only with a conversation that is on the disk, which it writes itself
	project := filepath.Join(os.Getenv("HOME"), ".claude", "projects", regexp.MustCompile(`[^A-Za-z0-9]`).ReplaceAllString(dir, "-"))
	require.NoError(t, os.MkdirAll(project, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(project, "sess-fake.jsonl"), nil, 0o600))
	sent := do(200, "POST", executions+"/"+id+"/messages", token, `{"lease_id":"`+lease+`","text":"MARK-text","client_msg_id":"m2"}`)
	finish(id, cursor)
	assert.Equal(t, "forty-two", answer(id, cursor, sent["turn_id"].(string)))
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
	srv.Close()
	shutdown() // what was still to be written is there now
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
	for _, code := range []string{"invalid_labels", "field_not_allowed"} { // the second is written in the background
		assert.True(t, strings.Contains(kept[files[0]], code), "%s is not there", code)
	}
	for where, text := range kept {
		assert.False(t, strings.Contains(text, token), "the token is in %s", where) // not Contains, which would print it
		assert.False(t, strings.Contains(text, "MARK-"), "what was asked is in %s", where)
	}
}
