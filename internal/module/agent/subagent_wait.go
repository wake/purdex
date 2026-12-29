package agent

import (
	"encoding/json"
	"sync"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// subagentWait remembers which agent caused a pane's current waiting light, and
// the status the light had before it. In memory only: a daemon restart loses it,
// and the light then clears on the next Stop or main-conversation event, as before.
type subagentWait struct {
	agentID string
	prior   agentpkg.Status
	seq     int64 // identitySeq of the waiting event: a hook that arrived before it does not touch the record (#4359)
}

type subagentWaits struct {
	mu sync.Mutex
	by map[string]subagentWait
}

func rawAgentID(req EventRequest) string {
	var raw struct {
		AgentID string `json:"agent_id"`
	}
	_ = json.Unmarshal(req.RawEvent, &raw)
	return raw.AgentID
}

// waitKey is the pane for a tmux event, the session id for a non-tmux one.
func waitKey(req EventRequest) string {
	if req.TmuxPaneID != "" {
		return "pane:" + req.TmuxPaneID
	}
	return "sid:" + req.SessionID
}

// noteWaiting records who caused a cc waiting event: the subagent named by
// agent_id, or nobody (a main-conversation waiting drops any record). prior is
// the light before this waiting; a waiting on top of a recorded waiting keeps
// the older prior.
func (m *Module) noteWaiting(req EventRequest, prior agentpkg.Status) {
	id := rawAgentID(req)
	key := waitKey(req)
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	if m.subWaits.by[key].seq > req.identitySeq {
		return
	}
	if id == "" {
		delete(m.subWaits.by, key)
		return
	}
	if m.subWaits.by == nil {
		m.subWaits.by = map[string]subagentWait{}
	}
	if old, ok := m.subWaits.by[key]; ok && prior == agentpkg.StatusWaiting {
		prior = old.prior
	}
	if prior == "" || prior == agentpkg.StatusWaiting {
		prior = agentpkg.StatusRunning
	}
	m.subWaits.by[key] = subagentWait{agentID: id, prior: prior, seq: req.identitySeq}
}

func (m *Module) dropWait(req EventRequest) {
	m.subWaits.mu.Lock()
	if key := waitKey(req); m.subWaits.by[key].seq <= req.identitySeq {
		delete(m.subWaits.by, key)
	}
	m.subWaits.mu.Unlock()
}

// forgetWait takes back the record req itself left: noteWaiting runs before the
// frame write, which may then refuse the event (#4359).
func (m *Module) forgetWait(req EventRequest) {
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	if key := waitKey(req); m.subWaits.by[key].seq == req.identitySeq {
		delete(m.subWaits.by, key)
	}
}

// takeSubagentWait reports the status a subagent's PostToolUse restores: only
// the agent that caused the recorded waiting clears it, once.
// consume drops the record on a match; the tmux path keeps it (frame state
// guards repeats), the non-tmux path has no frame and consumes.
func (m *Module) takeSubagentWait(req EventRequest, consume bool) (agentpkg.Status, bool) {
	id := rawAgentID(req)
	key := waitKey(req)
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	w, ok := m.subWaits.by[key]
	if !ok || id == "" || w.agentID != id || w.seq > req.identitySeq {
		return "", false
	}
	if consume {
		delete(m.subWaits.by, key)
	}
	return w.prior, true
}

// framePriorStatus is the sender's stored frame status, "" when it has none.
func (m *Module) framePriorStatus(req EventRequest) agentpkg.Status {
	if m.frames == nil || req.TmuxPaneID == "" {
		return ""
	}
	f, err := m.frames.GetByIdentity(req.TmuxPaneID, req.SenderPID, req.SenderStartTime)
	if err != nil || f == nil {
		return ""
	}
	return f.Status
}
