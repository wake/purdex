package agent

import (
	"log"
	"maps"
	"slices"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// The emit slot itself (hookEmitter, emitSession) is in hookemitter.go; this
// file keeps the light-baseline helper the snapshot uses.

// modEventSnapshot is the detail.mod_event of a light sent again for a
// subscriber whose snapshot differed from the baseline.
const modEventSnapshot = "snapshot"

// resendFor is how long a marked baseline is tried before it is given up.
const resendFor = 10 * time.Minute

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
	case prev != d && prev.resendBy == 0: // a mark keeps its first limit
		prev.resendBy = m.modClock().Add(resendFor).UnixNano()
		m.lastEmittedLights[session] = prev
	}
}

// syncWholeSnapshot is syncSnapshotItem for the items of one agent.snapshot,
// which replaces everything its subscriber knew: when it was sent, a baseline
// it did not list is marked too (a frame can be filtered out by a pid lookup
// that failed once). The caller holds emit.mu.
func (m *Module) syncWholeSnapshot(items []snapshotItem, sent bool) {
	listed := make(map[string]bool, len(items))
	for _, it := range items {
		m.syncSnapshotItem(it, sent)
		if it.proj != nil {
			listed[it.session] = true
		}
	}
	if !sent {
		return
	}
	until := m.modClock().Add(resendFor).UnixNano()
	m.mu.Lock()
	defer m.mu.Unlock()
	for session, d := range m.lastEmittedLights {
		if !listed[session] && d.resendBy == 0 {
			d.resendBy = until
			m.lastEmittedLights[session] = d
		}
	}
}

// resendOwedLights sends the current light of every session whose baseline is
// marked. It does not go through the dirty sids: a mod that comes back with a
// heartbeat marks none, and a frame may have no sid. The mark goes with the
// baseline the next frame replaces, so what could not be sent stays owed until
// resendFor has passed (the session may be gone for good).
//
// The panes are listed first, outside the emit slot: a stuck tmux ends the
// round here, and the reads inside the slot find a fresh shared listing.
func (m *Module) resendOwedLights(now time.Time) {
	owed := make(map[string]lightsDigest)
	m.mu.Lock()
	for session, d := range m.lastEmittedLights {
		if d.resendBy != 0 {
			owed[session] = d
		}
	}
	m.mu.Unlock()
	if len(owed) == 0 {
		return
	}
	snap, _, err := m.cachedPaneSnapshot(true)
	if err != nil || (snap != nil && snap.fallback) {
		return
	}
	for _, session := range slices.Sorted(maps.Keys(owed)) {
		if snap == nil || len(snap.sessionPaneCandidates(session)) > 0 {
			if m.emitSessionState(session, "mod", map[string]any{"mod_event": modEventSnapshot}) {
				delete(owed, session) // unreadable: stays marked and is not judged below; the others still go
			}
		}
	}

	// Tried once more above, so a long tmux outage alone gives nothing up. The
	// baseline goes with the mark: the subscribers no longer agree on it.
	gaveUp := 0
	m.mu.Lock()
	for session, d := range owed {
		if now.UnixNano() > d.resendBy && m.lastEmittedLights[session] == d {
			delete(m.lastEmittedLights, session)
			gaveUp++
		}
	}
	m.mu.Unlock()
	if gaveUp > 0 {
		log.Printf("[agent] gave up sending %d light(s) again after %v", gaveUp, resendFor)
	}
}
