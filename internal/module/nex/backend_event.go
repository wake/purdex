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
	// held: execution id + "\x00" + terminal frame, for each held_by already announced (manual resume).
	// shortcut: entries are never removed (one per held worker and terminal run per daemon run); prune if that ever grows.
	held map[string]bool
}

// firstHeld records that execID's held_by is announced for these terminal frames, and says whether one of them had not been
// yet: a new terminal run (a frame not seen before) is a new switch, a frame that went away is not.
func (b *backendEvents) firstHeld(execID string, frames []string) (first bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.held == nil {
		b.held = map[string]bool{}
	}
	for _, f := range frames {
		if k := execID + "\x00" + f; !b.held[k] {
			b.held[k], first = true, true
		}
	}
	return first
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
