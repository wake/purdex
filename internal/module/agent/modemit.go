package agent

import (
	"slices"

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
// A snapshot that differs from the baseline leaves the connections on
// different lights, and going back to the baseline would look like nothing to
// send (#4369): the baseline is marked, and resendOwedLights sends the light
// of the moment. The caller holds emit.mu (the snapshot's critical section)
// and m.mu; this takes neither.
func (m *Module) seedBaselineLocked(session string, p *SessionProjection, n agentpkg.NormalizedEvent) {
	if session == "" || p == nil || p.TopFrame == nil || n.Status == string(agentpkg.StatusClear) {
		return
	}
	d := lightsDigestOf(p, n)
	prev, ok := m.lastEmittedLights[session]
	switch {
	case !ok:
		m.lastEmittedLights[session] = d
	case prev != d:
		prev.resend = true
		m.lastEmittedLights[session] = prev
	}
}

// resendOwedLights sends the current light of every session whose baseline is
// marked. It does not go through the dirty sids: a mod that comes back with a
// heartbeat marks none, and a frame may have no sid. The mark goes with the
// baseline the next frame replaces, so what could not be sent stays owed.
func (m *Module) resendOwedLights() {
	m.mu.Lock()
	var owed []string
	for session, d := range m.lastEmittedLights {
		if d.resend {
			owed = append(owed, session)
		}
	}
	m.mu.Unlock()
	slices.Sort(owed)
	for _, session := range owed {
		if m.emitSessionState(session, "mod", map[string]any{"mod_event": modEventSnapshot}) {
			return // the projections cannot be read now: every other one would wait for the same timeout
		}
	}
}
