package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A paired device reads a Codex conversation the way it reads a Claude Code one (the routes are not split by provider):
// the snapshot and the stream, never the person's own messages or the search.
func TestDeviceScope_CodexConversation(t *testing.T) {
	const id = "00000000-0000-4000-8000-0000000000c1"
	home := t.TempDir()
	t.Setenv("HOME", home) // the daemon reads rollouts under $HOME/.codex
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "conversation", "v1", "codex-rollout", "codex-conversation", "input.jsonl"))
	require.NoError(t, err)
	dir := filepath.Join(home, ".codex", "sessions", "2026", "01", "01")
	require.NoError(t, os.MkdirAll(dir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "rollout-2026-01-01T00-00-00-"+id+".jsonl"), bytes.ReplaceAll(raw, []byte("session-1"), []byte(id)), 0o644))

	c, mux := realDaemonMux(t)
	_, tok := mintAndUse(t, c, "00000000-0000-4000-8000-00000000000a", "p_0123456789ab")
	base := "/api/conversations/codex/" + id

	snap := callWith(t, c, http.MethodGet, base, tok, nil)
	require.Equal(t, http.StatusOK, snap.Code, snap.Body.String())
	assert.Contains(t, snap.Body.String(), `"provider":"codex"`)
	for _, r := range []struct{ method, path string }{{"GET", base + "/prompts"}, {"POST", base + "/search"}} {
		w := callWith(t, c, r.method, r.path, tok, map[string]any{"q": "parser"})
		assert.Equal(t, http.StatusForbidden, w.Code, r.path)
		assert.Contains(t, w.Body.String(), "device_forbidden", r.path)
	}

	srv := httptest.NewServer(newOuterHandler(c, mux, mux, []string{"127.0.0.1"}))
	defer srv.Close()
	req, _ := http.NewRequest("POST", srv.URL+"/api/ws-ticket", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	var ticket struct{ Ticket string }
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&ticket))
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws/conversations/codex/"+id+"?ticket="+ticket.Ticket, nil)
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))
	var frame struct{ Type string }
	require.NoError(t, conn.ReadJSON(&frame))
	assert.Equal(t, "conversation.snapshot", frame.Type)
}
