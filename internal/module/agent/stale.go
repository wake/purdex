package agent

import (
	"maps"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/store"
)

// "No evidence" (agent-turn-outcome spec §5.1): a frame still says running,
// but nothing has been heard for it in a long while and no mod stream drives
// it. A mark only: the frame and its status are untouched.

const (
	staleAfter = 30 * time.Minute
	// staleStartGrace lets the mods' heartbeats come back after a daemon
	// restart before anything is judged.
	staleStartGrace = 2 * time.Minute
)

// hookSender is a hook's sender identity, the same three values its frame is
// keyed by.
type hookSender struct {
	pane  string
	pid   int
	start string
}

func isStale(status agentpkg.Status, modLive bool, last, firstSweep, now time.Time) bool {
	return status == agentpkg.StatusRunning && !modLive &&
		now.Sub(firstSweep) >= staleStartGrace && now.Sub(last) > staleAfter
}

// noteVerifiedHook keeps what verification read on req and records that the
// daemon heard from this sender at recv. It sits right after verification, not
// at the emit: several accepted hooks (a subagent's, an ignored one) return
// without emitting, and each is still a sign of life.
func (m *Module) noteVerifiedHook(req *EventRequest, info *agentpkg.ProcessInfo, recv time.Time) {
	req.verifiedInfo = info
	if req.TmuxPaneID == "" {
		return // no pane, no frame to judge
	}
	k := hookSender{req.TmuxPaneID, req.SenderPID, req.SenderStartTime}
	m.modMu.Lock()
	defer m.modMu.Unlock()
	if recv.After(m.hookSeen[k]) {
		m.hookSeen[k] = recv
	}
}

// noteModSeenLocked keeps when a stream that is leaving sid last reported it.
// modMu must be held.
func (m *Module) noteModSeenLocked(sid string, at time.Time) {
	if at.After(m.modSeen[sid]) {
		m.modSeen[sid] = at
	}
}

// lastUpdateLocked is the latest time the daemon heard anything for f.
// modMu must be held.
func (m *Module) lastUpdateLocked(f *store.Frame) time.Time {
	last := time.Unix(0, f.LastSeenAt)
	later := func(t time.Time) {
		if t.After(last) {
			last = t
		}
	}
	later(m.hookSeen[hookSender{f.PaneID, f.PID, f.ProcessStartTime}])
	if f.SessionID != "" {
		later(m.modSeen[f.SessionID])
		// Every stream still held, not only a live one: a stream that has just
		// gone quiet is evidence until it is dropped into modSeen.
		for _, st := range m.modStreams {
			if st.SID == f.SessionID {
				later(st.LastEvent)
			}
		}
	}
	return last
}

// announceStale judges the sweep's survivors and sends the light of every
// session whose mark changed. A change that could not be sent stays in
// stalePending for the next sweep. Only the sweep calls it.
func (m *Module) announceStale(survivors []store.Frame, listedAt time.Time) {
	changed := m.judgeStale(survivors, listedAt, m.modClock())
	alive := make(map[string]bool, len(survivors))
	for _, f := range survivors {
		alive[f.FrameID] = true
	}
	m.modMu.Lock()
	for _, f := range changed {
		m.stalePending[f.FrameID] = f.PaneID
	}
	maps.DeleteFunc(m.stalePending, func(id, _ string) bool { return !alive[id] })
	pending := maps.Clone(m.stalePending)
	m.modMu.Unlock()
	if len(pending) == 0 {
		return
	}
	// No lock from here on: the projection behind the emit takes modMu.
	// Forced, so the projection's cached listing is at least as new as this one.
	snap, _, err := m.cachedPaneSnapshot(true)
	if err != nil {
		return
	}
	nameOf := m.paneNameFunc(snap)
	retries := make(map[string]bool) // one emit per session
	for id, paneID := range pending {
		name := nameOf(paneID)
		if name == "" {
			continue
		}
		retry, tried := retries[name]
		if !tried {
			code := m.resolveSessionCode(name)
			retry = code == "" || m.emitCodeState(code, name, "stale", nil)
			retries[name] = retry
		}
		if !retry {
			m.modMu.Lock()
			delete(m.stalePending, id)
			m.modMu.Unlock()
		}
	}
}

// staleFor is how long nothing has been heard for a marked frame; 0 when it
// is not marked, or something arrived since it was judged. modMu must be held.
func (m *Module) staleFor(f *store.Frame, now time.Time) time.Duration {
	since, ok := m.staleSince[f.FrameID]
	if !ok {
		return 0
	}
	last := m.lastUpdateLocked(f)
	if last.After(since) {
		return 0
	}
	return now.Sub(last)
}

// judgeStale marks the root frames among survivors (the sweep's) that lack
// evidence, and returns those whose mark changed. One that is not Verified (the
// sweep could not read its identity) keeps the mark it has. listedAt is when
// the sweep listed the frames: evidence newer than that may belong to a frame
// the list missed, so it is kept.
func (m *Module) judgeStale(survivors []store.Frame, listedAt, now time.Time) (changed []store.Frame) {
	m.modMu.Lock()
	defer m.modMu.Unlock()
	if m.firstSweepAt.IsZero() {
		m.firstSweepAt = now
	}
	frames := make(map[string]bool, len(survivors))
	senders := make(map[hookSender]bool, len(survivors))
	sids := make(map[string]bool, len(survivors))
	for i := range survivors {
		f := &survivors[i]
		frames[f.FrameID] = true
		senders[hookSender{f.PaneID, f.PID, f.ProcessStartTime}] = true
		sids[f.SessionID] = true
		if f.ParentFrameID != "" || !f.Verified {
			continue
		}
		st := m.modStreams[m.modBySID[f.SessionID]]
		live := f.SessionID != "" && st != nil && st.SID == f.SessionID && st.Live(now)
		last := m.lastUpdateLocked(f)
		_, was := m.staleSince[f.FrameID]
		is := isStale(f.Status, live, last, m.firstSweepAt, now)
		if is {
			m.staleSince[f.FrameID] = last
		} else {
			delete(m.staleSince, f.FrameID)
		}
		if is != was {
			changed = append(changed, *f)
		}
	}
	for id := range m.staleSince {
		if !frames[id] {
			delete(m.staleSince, id)
		}
	}
	for k, at := range m.hookSeen {
		if !senders[k] && at.Before(listedAt) {
			delete(m.hookSeen, k)
		}
	}
	for sid, at := range m.modSeen {
		if !sids[sid] && at.Before(listedAt) {
			delete(m.modSeen, sid)
		}
	}
	return changed
}
