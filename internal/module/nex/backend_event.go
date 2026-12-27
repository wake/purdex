package nex

import (
	"encoding/json"
	"sync"

	"github.com/wake/purdex/internal/core"
)

// backendEvents numbers and sends conversation.backend frames. One mutex wraps "seq++" and the broadcast, so concurrent
// callers are delivered in seq order (BroadcastStrictTo does not order concurrent calls itself).
type backendEvents struct {
	mu  sync.Mutex
	seq uint64
}

// broadcastBackend tells the nex=v1 subscribers which side now owns conversation sid (spec 2026-12-28 §3). tmuxSession is a
// session code ("" when unknown). Callers hold no module mutex other than the sid transfer lock.
func (m *Module) broadcastBackend(sid, backend, execID, tmuxSession, cause string) {
	if sid == "" {
		m.logf("nex: conversation.backend (%s): no session id, not sent", cause)
		return
	}
	if m.core == nil || m.core.Events == nil {
		return
	}
	value, _ := json.Marshal(map[string]string{
		"provider": "claude", "session_id": sid, "backend": backend,
		"execution_id": execID, "tmux_session": tmuxSession, "cause": cause,
	})
	m.backendEv.mu.Lock()
	defer m.backendEv.mu.Unlock()
	m.backendEv.seq++
	m.core.Events.BroadcastStrictTo(core.FeatureNexV1, core.HostEvent{
		Type: "conversation.backend", Session: tmuxSession, Value: string(value),
		Epoch: m.core.BootID, Seq: m.backendEv.seq,
	})
}

// sessionCodeOf is the code of the tmux session a hook named, "" when unknown: tmux_session is a session code on every cause.
func (m *Module) sessionCodeOf(tmuxName string) string {
	if tmuxName == "" || m.sessions == nil {
		return ""
	}
	list, err := m.sessions.ListSessions()
	if err != nil {
		return ""
	}
	for _, s := range list {
		if s.Name == tmuxName {
			return s.Code
		}
	}
	return ""
}
