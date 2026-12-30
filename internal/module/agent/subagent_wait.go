package agent

import (
	"encoding/json"
	"sync"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// subagentWait remembers which agent caused a pane's current waiting light, and
// the status the light had before it. A main-conversation waiting has no agentID
// and no prior: it only shuts out older asks. In memory only: a daemon restart loses it,
// and the light then clears on the next Stop or main-conversation event, as before.
type subagentWait struct {
	agentID string
	prior   agentpkg.Status
	seq     int64 // identitySeq of the waiting event: older hooks may neither replace nor answer it
	taken   bool  // a tool call has answered it, maybe before its own write landed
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
// agent_id, or the main conversation. A record from a later hook stays. prior is
// the light before this waiting; a waiting on top of a recorded waiting keeps
// the older prior. A main-conversation record leaves prior empty, so an ask on
// top of it goes back to running.
func (m *Module) noteWaiting(req EventRequest, prior agentpkg.Status) {
	id := rawAgentID(req)
	key := waitKey(req)
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	old, ok := m.subWaits.by[key]
	if ok && old.seq > req.identitySeq {
		return
	}
	if m.subWaits.by == nil {
		m.subWaits.by = map[string]subagentWait{}
	}
	if id == "" {
		prior = ""
	} else {
		if ok && prior == agentpkg.StatusWaiting {
			prior = old.prior
		}
		if prior == "" || prior == agentpkg.StatusWaiting {
			prior = agentpkg.StatusRunning
		}
	}
	m.subWaits.by[key] = subagentWait{agentID: id, prior: prior, seq: req.identitySeq}
}

// dropWait ends a recorded wait, unless the hook arrived before it: that hook's
// status is refused (#4359), and a waiting without its record is never cleared.
func (m *Module) dropWait(req EventRequest) {
	m.subWaits.mu.Lock()
	if key := waitKey(req); m.subWaits.by[key].seq <= req.identitySeq {
		delete(m.subWaits.by, key)
	}
	m.subWaits.mu.Unlock()
}

// takeSubagentWait reports the status a subagent's PostToolUse restores: only
// the agent that caused the recorded waiting clears it, once, and only with a
// tool call that arrived after the ask. seq is the ask's number: the release is
// written under it, so whatever arrived after the ask still outranks it.
// consume drops the record on a match; the tmux path keeps it (frame state
// guards repeats), the non-tmux path has no frame and consumes.
func (m *Module) takeSubagentWait(req EventRequest, consume bool) (prior agentpkg.Status, seq int64, matched bool) {
	id := rawAgentID(req)
	key := waitKey(req)
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	w, ok := m.subWaits.by[key]
	if !ok || id == "" || w.agentID != id || w.seq > req.identitySeq {
		return "", 0, false
	}
	if consume {
		delete(m.subWaits.by, key)
	} else {
		w.taken = true // here, not after the write: the ask's write may land between the two
		m.subWaits.by[key] = w
	}
	return w.prior, w.seq, true
}

// answeredWait reports the light to restore when the ask this hook recorded was
// already answered.
func (m *Module) answeredWait(req EventRequest) (agentpkg.Status, bool) {
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	w := m.subWaits.by[waitKey(req)]
	return w.prior, w.taken && w.seq == req.identitySeq
}

// releaseSubagentWait answers the pane's current waiting when req is a tool call
// of the agent that raised it, and numbers req's status write after that ask.
// The record is not consumed: it must survive a failed or lost frame write so
// the hook's retry can still clear the light. The frame no longer being waiting
// is what stops a repeat.
func (m *Module) releaseSubagentWait(req *EventRequest) (agentpkg.Status, bool) {
	if m.framePriorStatus(*req) != agentpkg.StatusWaiting {
		return "", false
	}
	prior, seq, ok := m.takeSubagentWait(*req, false)
	if ok {
		req.statusSeq = seq
	}
	return prior, ok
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
