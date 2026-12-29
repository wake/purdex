package store

import (
	"errors"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// ErrHookOutOfOrder reports that a hook's status was refused because the row
// already carries the status of a hook that arrived later. It is not a failure.
var ErrHookOutOfOrder = errors.New("hook event is older than the one that set the status")

// UpdateHookPath updates the columns that a general-hook status transition
// (applyFrameEvent's frame != nil branch for non-SessionEnd/SubagentStart/
// SubagentStop events) needs to touch on an existing frame — everything
// except started_at and, crucially, subagents_json. Leaving subagents_json
// out of the SQL prevents a hook handler's stale baseline from clobbering
// concurrent proxy/native subagent mutations on the same row (#632 R8).
//
// frame.StatusSeq orders the write (#4359): two hooks of one process can be in
// flight at once, and the one that arrived first may reach this UPDATE last.
// last_seen_at cannot order them: a proxy attach or a probe moves it without
// being a newer hook, and it is read after verification, so a slow older event
// carries the later time. An empty frame.Status is a hook that says nothing
// about the status: the stored one stays, and nothing is refused or numbered.
//
// Returns sql.ErrNoRows if the frame does not exist and ErrHookOutOfOrder if a
// later hook already set the status.
func (s *FramesStore) UpdateHookPath(frame Frame) error {
	defer s.touch() // the cached roots read (ListRootsBySessionIDCached) must not outlive this write
	status, seq := string(frame.Status), frame.StatusSeq
	if status == "" {
		seq = 0
	}
	res, err := s.db.Exec(`
		UPDATE agent_frames SET
			agent_type = ?,
			ppid = ?,
			parent_frame_id = ?,
			is_root = CASE WHEN ? <> '' THEN 0 ELSE is_root END,
			status = COALESCE(NULLIF(?, ''), status),
			status_seq = MAX(status_seq, ?),
			last_seen_at = ?,
			verified = ?
		WHERE frame_id = ? AND (? = '' OR status_seq <= ?)
	`, frame.AgentType, frame.PPID, nullString(frame.ParentFrameID), frame.ParentFrameID,
		status, seq, frame.LastSeenAt, boolToInt(frame.Verified), frame.FrameID, status, seq)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected > 0 {
		return nil
	}
	// Zero rows: the frame is gone, or the guard refused a stale status.
	var one int
	if err := s.db.QueryRow(`SELECT 1 FROM agent_frames WHERE frame_id = ?`, frame.FrameID).Scan(&one); err != nil {
		return err // sql.ErrNoRows when the frame is gone
	}
	return ErrHookOutOfOrder
}

// WaitingSeq is the status_seq of the frame when it is waiting: which hook that
// waiting is from. sql.ErrNoRows when there is no such frame or it is not waiting.
func (s *FramesStore) WaitingSeq(paneID string, pid int, processStartTime string) (seq int64, err error) {
	err = s.db.QueryRow(`SELECT status_seq FROM agent_frames
		WHERE pane_id = ? AND pid = ? AND process_start_time = ? AND status = ?`,
		paneID, pid, processStartTime, string(agentpkg.StatusWaiting)).Scan(&seq)
	return seq, err
}
