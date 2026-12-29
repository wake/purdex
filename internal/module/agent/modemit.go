package agent

import (
	agentpkg "github.com/wake/purdex/internal/agent"
)

// The emit slot itself (hookEmitter, emitSession) is in hookemitter.go; this
// file keeps the light-baseline helper the snapshot uses.

// modEventSnapshot is the detail.mod_event of a light sent again for a
// subscriber whose snapshot differed from the baseline.
const modEventSnapshot = "snapshot"

// seedBaselineLocked records the frame a snapshot just sent as session's
// baseline, but only when the session has none: the baseline stands for what
// every connection has seen, so a connection arriving later must not rewrite
// it. Without a seed the first mod worker round after a daemon restart would
// send the light the subscriber was just told.
//
// A snapshot that differs from the baseline leaves the two connections on
// different lights, and going back to the baseline would look like nothing to
// send (#4369). So the baseline is marked to equal no light until the next
// frame replaces it, and the session's sid is marked dirty: a mod that comes
// back with a heartbeat marks nothing itself. The caller holds emit.mu (the
// snapshot's critical section) and m.mu; this takes modMu.
func (m *Module) seedBaselineLocked(session string, p *SessionProjection, n agentpkg.NormalizedEvent) {
	if session == "" || p == nil || p.TopFrame == nil || n.Status == string(agentpkg.StatusClear) {
		return
	}
	d := lightsDigestOf(p, n)
	prev, ok := m.lastEmittedLights[session]
	if !ok {
		m.lastEmittedLights[session] = d
		return
	}
	if prev == d {
		return
	}
	prev.resend = true
	m.lastEmittedLights[session] = prev
	if sid := projectionSessionID(p); sid != "" {
		m.modMu.Lock()
		if _, ok := m.modDirty[sid]; !ok {
			m.markDirtyLocked(sid, modEventSnapshot)
		}
		m.modMu.Unlock()
	}
}
