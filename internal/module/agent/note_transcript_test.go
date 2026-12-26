package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/core"
)

type noteCall struct{ agentType, sessionID, path string }

type fakeNoter struct {
	mu    sync.Mutex
	calls []noteCall
}

func (f *fakeNoter) NoteTranscript(a, s, p string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, noteCall{a, s, p})
}

// Only a process start can change the account; a start the daemon missed (it was down) is caught at the next prompt, before any
// rate limit can stop that turn (a stop failure may carry no transcript path), or at the stop failure or the end. Those four are
// parsed for it: the tool hooks, with their large payloads, pay nothing.
func TestNoteTranscript_StartAndEndReachTheAccountsService(t *testing.T) {
	codexStart, err := os.ReadFile(filepath.Join("..", "..", "agent", "codex", "testdata", "codex-0.153.4-payloads", "PdxSessionStart.json"))
	if err != nil {
		t.Fatal(err)
	}
	var codexSession struct {
		SessionID string `json:"session_id"`
		Path      string `json:"transcript_path"`
	}
	if err := json.Unmarshal(codexStart, &codexSession); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		agent, sid, path string
	}{
		{"cc", "cc-sess", "/h/.claude/projects/-w/cc-sess.jsonl"},
		{"codex", codexSession.SessionID, codexSession.Path},
	}
	for _, c := range cases {
		for _, event := range []string{"SessionStart", "UserPromptSubmit", "StopFailure", "PostToolUse", "SessionEnd"} {
			t.Run(c.agent+"/"+event, func(t *testing.T) {
				m := newIdentityTestModule(t)
				m.core = core.New(core.CoreDeps{Registry: core.NewServiceRegistry()})
				n := &fakeNoter{}
				m.core.Registry.Register(accounts.ConversationKey, n)
				seedFrame(t, m, "%5", c.agent, 100, "t100", 10)
				raw, _ := json.Marshal(map[string]any{"hook_event_name": event, "session_id": c.sid, "cwd": "/w", "transcript_path": c.path})
				req, result := ordinaryEventReq("%5", 100, "t100", raw)
				req.AgentType, req.PurdexName = c.agent, "Pdx"+event
				if _, _, err := m.applyFrameEvent(req, result, 100); err != nil {
					t.Fatal(err)
				}
				want := []noteCall{{c.agent, c.sid, c.path}}
				if event == "PostToolUse" {
					want = nil
				}
				if len(n.calls) != len(want) || (len(want) == 1 && n.calls[0] != want[0]) {
					t.Fatalf("calls = %+v, want %+v", n.calls, want)
				}
			})
		}
	}
}

func TestNoteTranscript_NoServiceOrNoCoreIsFine(t *testing.T) {
	m := newIdentityTestModule(t)
	seedFrame(t, m, "%5", "cc", 100, "t100", 10)
	raw := json.RawMessage(`{"session_id":"s","cwd":"/w","transcript_path":"/h/.claude/projects/p/s.jsonl"}`)
	req, result := ordinaryEventReq("%5", 100, "t100", raw)
	if _, _, err := m.applyFrameEvent(req, result, 100); err != nil { // core is nil
		t.Fatal(err)
	}
	m.core = core.New(core.CoreDeps{Registry: core.NewServiceRegistry()})
	m.core.Registry.Register(accounts.ConversationKey, "not a noter")
	if _, _, err := m.applyFrameEvent(req, result, 200); err != nil {
		t.Fatal(err)
	}
}
