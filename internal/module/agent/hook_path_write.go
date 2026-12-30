package agent

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/store"
)

// afterHookPathFn runs between the write and the re-read: a seam so a test can
// end the frame there. Production never reassigns it.
var afterHookPathFn = func(*Module, string) {}

// writeSeq is the arrival number the hook's status is written under.
func (r EventRequest) writeSeq() int64 {
	if r.statusSeq != 0 {
		return r.statusSeq
	}
	return r.identitySeq
}

// writeHookPath writes a general hook onto the sender's existing frame and
// returns the row as it is afterwards (nil when it is gone). An empty status
// keeps the stored one. stale reports that a hook which arrived later had
// already set the status (#4359) or answered this ask: its status goes nowhere.
func (m *Module) writeHookPath(req EventRequest, frame store.Frame, ppid int, parentFrameID string, status agentpkg.Status, ts int64) (row *store.Frame, stale bool, err error) {
	frame.AgentType = req.AgentType
	frame.PPID = ppid
	frame.ParentFrameID = parentFrameID
	frame.Status, frame.StatusSeq = status, req.writeSeq()
	frame.LastSeenAt = ts
	frame.Verified = true
	err = m.frames.UpdateHookPath(frame)
	if stale = errors.Is(err, store.ErrHookOutOfOrder); stale {
		log.Printf("[agent] hook_status_stale_event: frame=%s pane=%s event=%s seq=%d", frame.FrameID, req.TmuxPaneID, req.PurdexName, req.writeSeq())
	} else if err != nil {
		return nil, false, err
	}
	afterHookPathFn(m, frame.FrameID)
	// A tool call may have answered this ask before the write above: take the waiting back, and send nothing of it.
	if prior, ok := m.answeredWait(req); ok && err == nil && status == agentpkg.StatusWaiting {
		frame.Status, stale = prior, true
		if err = m.frames.UpdateHookPath(frame); err != nil && !errors.Is(err, store.ErrHookOutOfOrder) {
			return nil, false, err
		}
	}
	row, err = m.frames.GetByIdentity(req.TmuxPaneID, req.SenderPID, req.SenderStartTime)
	return row, stale, err
}

// insertFrame writes the row of a sender that had no frame. It starts with an
// empty subagent list: there is nothing to clobber yet. Another hook of the same
// sender may have inserted it meanwhile; stale reports that a later one had
// already set the status. An empty status (stored as idle on a new row) takes no
// arrival number, so it cannot shut out an earlier hook that does name one.
func (m *Module) insertFrame(req EventRequest, lifecycle agentpkg.LifecycleEventKind, ppid int, parentFrameID string, status agentpkg.Status, startedAt, ts int64) (stored store.Frame, stale bool, err error) {
	seq, startSeq := req.writeSeq(), int64(0)
	if lifecycle == agentpkg.LifecycleSessionStart {
		startSeq = req.identitySeq
	}
	if status == "" {
		status, seq = agentpkg.StatusIdle, 0
	}
	m.bumpTmuxGen() // a new frame may sit in a pane the shared listing has not seen
	stored, err = m.frames.Upsert(store.Frame{
		PaneID:           req.TmuxPaneID,
		AgentType:        req.AgentType,
		PID:              req.SenderPID,
		PPID:             ppid,
		ProcessStartTime: req.SenderStartTime,
		ParentFrameID:    parentFrameID,
		Subagents:        []agentpkg.SubagentRef{},
		Status:           status,
		StatusSeq:        seq,
		StartSeq:         startSeq,
		StartedAt:        startedAt,
		LastSeenAt:       ts,
		Verified:         true,
	})
	if err == nil && seq != 0 {
		stale, err = m.frames.StatusSetAfter(stored.FrameID, seq)
	}
	return stored, stale, err
}

// finishStaleHook answers a hook whose status was refused (#4359). Its own
// status, detail and event name go nowhere: not to the in-memory view, the
// clients or the notify feed. What it did record in its own order before this
// (the turn's conclusion, see noteHookTurn) may have changed the light, so the
// current one is sent if it is not the one already on the wire.
func (m *Module) finishStaleHook(w http.ResponseWriter, req EventRequest, trace *hookTraceCollector) {
	if m.core != nil {
		// The light is read by name and sent by the hook's tmux session id: only while both still mean one session.
		if code, _ := m.resolveSessionCodeFromHook(req); code != "" && code == m.resolveSessionCode(req.TmuxSession) {
			m.emitCodeState(code, req.TmuxSession, "stale", nil)
		}
	}
	trace.Finish("completed", "stale_hook")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// senderFrameInError reports whether the sender's own frame is in error. A
// missing frame, a missing store or a failed read all say no: the guard only
// ever holds a state it can see, and a hook must not be dropped on a guess.
func (m *Module) senderFrameInError(req EventRequest) bool {
	if m.frames == nil {
		return false
	}
	frame, err := m.frames.GetByIdentity(req.TmuxPaneID, req.SenderPID, req.SenderStartTime)
	if err != nil {
		log.Printf("[handler] error guard frame lookup: %v", err)
		return false
	}
	return frame != nil && frame.Status == agentpkg.StatusError
}
