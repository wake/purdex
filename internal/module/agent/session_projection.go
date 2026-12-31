package agent

import (
	"fmt"

	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/tmux"
)

// maxSessionIDLookups bounds one read's per-pane session id questions (~27 ms each, so about the 2 s lookup deadline).
const maxSessionIDLookups = 64

// sessionRead is what one projection read is about: the session's name and, when the caller knows it, its tmux id
// ("$N"), which a rename does not change (#4448).
type sessionRead struct {
	id, name string
	asked    map[string]string // pane → the session id tmux answered
	lookups  int               // questions put to tmux, across a re-list
	over     bool              // more than maxSessionIDLookups panes had to be asked
}

// listed says a listing row is the session's. A row without an id (only a fake executor's) is matched by name.
func (r *sessionRead) listed(p tmux.PanePlacement) bool {
	if r.id == "" || p.SessionID == "" {
		return p.SessionName == r.name
	}
	return p.SessionID == r.id
}

// has says the pane is in the session. nameOf answers the reads without an id.
func (r *sessionRead) has(snap *paneSnapshot, paneID string, nameOf func(string) string) bool {
	if r.id == "" || snap == nil {
		return nameOf(paneID) == r.name
	}
	if !snap.fallback {
		p, ok := snap.panes[paneID]
		if !ok {
			return false
		}
		if !p.Ambiguous {
			return r.listed(p)
		}
	}
	id, ok := r.asked[paneID]
	if !ok {
		if r.lookups >= maxSessionIDLookups {
			r.over = true
			return false
		}
		r.lookups++
		ctx, cancel := snap.lookupCtx()
		defer cancel()
		var err error
		if id, err = snap.m.tmux.PaneSessionID(ctx, paneID); err != nil {
			snap.noteLookup(err)
			id = ""
		}
		if r.asked == nil {
			r.asked = make(map[string]string)
		}
		r.asked[paneID] = id
	}
	return id == r.id
}

// failed is why this read cannot be answered: a cut-off lookup is "unreadable", never "not in the session".
func (r *sessionRead) failed(snap *paneSnapshot) error {
	if r.over {
		return fmt.Errorf("%w: more than %d panes needed their session id", errPaneSnapshotTimeout, maxSessionIDLookups)
	}
	if snap.expired() {
		return errExpired() // a name that timed out is unreadable, not "no session here" (#717)
	}
	return nil
}

// nameTaken is the answer for a session with no projection whose name the listing gives to another session. A fallback
// snapshot lists nothing, so there it is unknown and the answer stays nil.
func (r *sessionRead) nameTaken(snap *paneSnapshot) *SessionProjection {
	if r.id == "" || snap == nil {
		return nil
	}
	for _, p := range snap.panes {
		if p.SessionName == r.name && p.SessionID != "" && p.SessionID != r.id {
			return &SessionProjection{NameMoved: true}
		}
	}
	return nil
}

// projectionForSession reads sessionName's projection. With a tmux it reads only that session's panes' frames, from the
// shared pane listing (#3092 A); the result equals projectionForSessionGlobal's by construction (every step after the read is
// per pane and the global path discards other sessions' panes).
func (m *Module) projectionForSession(sessionName string) (*SessionProjection, error) {
	return m.readProjection(&sessionRead{name: sessionName})
}

// projectionForSessionCode is projectionForSession for a caller that sends by session code: the panes are the ones of
// the code's tmux session whatever it is called by now. A code that decodes to no id reads by name alone.
func (m *Module) projectionForSessionCode(code, sessionName string) (*SessionProjection, error) {
	id, err := session.DecodeSessionID(code)
	if err != nil {
		id = ""
	}
	return m.readProjection(&sessionRead{id: id, name: sessionName})
}

func (m *Module) readProjection(r *sessionRead) (*SessionProjection, error) {
	if m.frames == nil {
		return nil, nil
	}
	if m.listFramesFn != nil || m.tmux == nil {
		return m.globalProjection(r)
	}
	snap, fromCache, err := m.cachedPaneSnapshot(false)
	for {
		if err != nil {
			return nil, err
		}
		if snap == nil {
			return m.globalProjection(r)
		}
		if snap.fallback {
			return m.projectionForSessionFallback(r, snap)
		}
		ids := snap.paneCandidates(r.listed)
		sel, serr := m.scopedProjection(r, snap, ids) // not := err, the re-list below sets the outer one
		// A session the cached listing does not know may be brand new, and a name it gives elsewhere may just have been
		// renamed: list once more before concluding either (a forced listing is never fromCache).
		if serr != nil || !fromCache || !(len(ids) == 0 || (sel != nil && sel.NameMoved)) {
			return sel, serr
		}
		r.asked = nil // a pane may have changed session since the old listing
		snap, fromCache, err = m.cachedPaneSnapshot(true)
	}
}

// scopedProjection reads the frames of the candidate panes only.
func (m *Module) scopedProjection(r *sessionRead, snap *paneSnapshot, ids []string) (*SessionProjection, error) {
	if len(ids) == 0 {
		return r.nameTaken(snap), nil
	}
	frames, err := m.frames.ListByPanes(ids)
	if err != nil {
		return nil, err
	}
	if len(frames) == 0 {
		return r.nameTaken(snap), nil
	}
	// An Ambiguous pane belongs to the session only if tmux says so for that pane alone.
	names := make(map[string]string)
	nameOf := func(paneID string) string {
		if n, ok := names[paneID]; ok {
			return n
		}
		n := snap.sessionName(paneID)
		names[paneID] = n
		return n
	}
	kept := frames[:0]
	for _, f := range frames {
		if r.has(snap, f.PaneID, nameOf) {
			kept = append(kept, f)
		}
	}
	frames = m.filterProjectionFrames(kept, snap)
	if err := r.failed(snap); err != nil {
		return nil, err
	}
	projections := BuildSessionProjections(frames)
	m.applyModOverlay(projections)
	return m.pickProjection(r, snap, projections, nameOf)
}

// pickProjection selects the session's representative pane and says whether the name has left the session.
func (m *Module) pickProjection(r *sessionRead, snap *paneSnapshot, projections []SessionProjection, nameOf func(string) string) (*SessionProjection, error) {
	sel := selectProjectionWhere(func(paneID string) bool { return r.has(snap, paneID, nameOf) }, projections)
	if sel != nil && r.id != "" && snap != nil {
		sel.NameMoved = nameOf(sel.PaneID) != r.name
	}
	if err := r.failed(snap); err != nil {
		return nil, err
	}
	if sel == nil {
		sel = r.nameTaken(snap)
	}
	return sel, nil
}

// projectionForSessionFallback is the global read over a snapshot already taken (the batch call failed without timing out,
// so panes can only be asked one by one and the session's panes cannot be listed).
func (m *Module) projectionForSessionFallback(r *sessionRead, snap *paneSnapshot) (*SessionProjection, error) {
	frames, err := m.frames.ListAll()
	if err != nil {
		return nil, err
	}
	if len(frames) == 0 {
		return nil, nil
	}
	projections, snap, err := m.projectionsFromFrames(frames, snap)
	if err != nil {
		return nil, err
	}
	return m.pickProjection(r, snap, projections, m.paneNameFunc(snap))
}

// projectionForSessionGlobal is the full-table read projectionForSession is equivalent to: every frame of every session,
// filtered, then the session's own pane picked. Kept for the no-tmux / batch-failed / test-seam cases and as the reference
// the scoped read is tested against.
func (m *Module) projectionForSessionGlobal(sessionName string) (*SessionProjection, error) {
	return m.globalProjection(&sessionRead{name: sessionName})
}

func (m *Module) globalProjection(r *sessionRead) (*SessionProjection, error) {
	projections, snap, err := m.liveFrameProjectionsWithSnapshot()
	if err != nil {
		return nil, err
	}
	return m.pickProjection(r, snap, projections, m.paneNameFunc(snap))
}

func (m *Module) selectSessionProjection(sessionName string, projections []SessionProjection) *SessionProjection {
	// Only the name matters here; resolvePaneSession would also pay a
	// resolveSessionCode (LookupCodeByName / ListSessions) per projection for a
	// code this function discards.
	return m.selectSessionProjectionBy(sessionName, projections, m.paneSessionName)
}

// selectSessionProjectionBy picks the representative projection of the tmux
// session sessionName (spec 7): the pane whose effective light ranks highest
// (projectionRankGreater), using nameOf for the pane→session-name step. The
// returned copy's Background is the highest across all the session's panes;
// everything else (dots, agent type, model, source, status) is the
// representative pane's.
func (m *Module) selectSessionProjectionBy(sessionName string, projections []SessionProjection, nameOf func(paneID string) string) *SessionProjection {
	return selectProjectionWhere(func(paneID string) bool { return nameOf(paneID) == sessionName }, projections)
}

// selectProjectionWhere is selectSessionProjectionBy over the panes in says are the session's.
func selectProjectionWhere(in func(paneID string) bool, projections []SessionProjection) *SessionProjection {
	var selected *SessionProjection
	background := ""
	for i := range projections {
		if !in(projections[i].PaneID) {
			continue
		}
		background = higherBackground(background, projections[i].Background)
		if selected == nil || projectionRankGreater(projections[i], *selected) {
			projection := projections[i]
			selected = &projection
		}
	}
	if selected != nil {
		selected.Background = background
	}
	return selected
}
