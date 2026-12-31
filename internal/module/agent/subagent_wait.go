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
	refused int   // older asks turned away: a release matched before one is out of date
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
		old.refused++
		m.subWaits.by[key] = old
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

// matchSubagentWait reports the recorded wait a subagent's PostToolUse answers:
// only the agent that caused the waiting, and only with a tool call that arrived
// after the ask. It only reads: the record must survive a lost frame write.
// The release restores w.prior and is written under w.seq, so whatever arrived
// after the ask still outranks it.
func (m *Module) matchSubagentWait(req EventRequest) (w subagentWait, matched bool) {
	id := rawAgentID(req)
	key := waitKey(req)
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	w, ok := m.subWaits.by[key]
	if !ok || id == "" || w.agentID != id || w.seq > req.identitySeq {
		return subagentWait{}, false
	}
	return w, true
}

// takeSubagentWait drops the record if it is still w. false: it was dropped,
// replaced, or an older ask arrived late, so the matched release is out of date.
// Only the non-tmux path takes; on the tmux path frame state guards repeats.
func (m *Module) takeSubagentWait(req EventRequest, w subagentWait) bool {
	m.subWaits.mu.Lock()
	defer m.subWaits.mu.Unlock()
	key := waitKey(req)
	if now, ok := m.subWaits.by[key]; !ok || now != w {
		return false
	}
	delete(m.subWaits.by, key)
	return true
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
	w, ok := m.matchSubagentWait(*req)
	if ok {
		req.statusSeq = w.seq
	}
	return w.prior, ok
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
