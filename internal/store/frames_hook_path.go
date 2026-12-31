package store

import (
	"database/sql"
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
// On an equal number a waiting is refused unless the row is still waiting.
// Answering an ask writes under that ask's own number, so a row that left
// waiting at this number was answered; one still waiting is the same hook
// writing twice.
//
// Returns sql.ErrNoRows if the frame does not exist and ErrHookOutOfOrder if a
// later hook already set the status or this waiting was answered.
func (s *FramesStore) UpdateHookPath(frame Frame) error {
	defer s.touch() // the cached roots read (ListRootsBySessionIDCached) must not outlive this write
	status, seq := string(frame.Status), frame.StatusSeq
	if status == "" {
		seq = 0
	}
	// The parent id is looked up by the write itself: it may have been deleted since the caller read it (#4448).
	res, err := s.db.Exec(`
		UPDATE agent_frames SET
			agent_type = ?,
			ppid = ?,
			parent_frame_id = (SELECT frame_id FROM agent_frames WHERE frame_id = ?),
			is_root = CASE WHEN ? <> '' THEN 0 ELSE is_root END,
			status = COALESCE(NULLIF(?, ''), status),
			status_seq = MAX(status_seq, ?),
			last_seen_at = ?,
			verified = ?
		WHERE frame_id = ? AND (? = '' OR status_seq < ?
			OR (status_seq = ? AND (? <> 'waiting' OR status = 'waiting' OR ? = 0)))
	`, frame.AgentType, frame.PPID, nullString(frame.ParentFrameID), frame.ParentFrameID,
		status, seq, frame.LastSeenAt, boolToInt(frame.Verified), frame.FrameID, status, seq, seq, status, seq)
	if err != nil {
		return err
	}
	return s.orderedWriteResult(res, frame.FrameID)
}

// SetStatusInOrder is UpdateHookPath for a hook that says nothing but its
// status (Esc): no other column is written back from an earlier read. Same errors.
func (s *FramesStore) SetStatusInOrder(frameID string, status agentpkg.Status, seq, lastSeenAt int64) error {
	defer s.touch() // the cached roots read (ListRootsBySessionIDCached) must not outlive this write
	res, err := s.db.Exec(`UPDATE agent_frames SET status = ?, status_seq = ?, last_seen_at = ? WHERE frame_id = ? AND status_seq <= ?`,
		string(status), seq, lastSeenAt, frameID, seq)
	if err != nil {
		return err
	}
	return s.orderedWriteResult(res, frameID)
}

// orderedWriteResult tells the two reasons an ordered write changed no row apart.
func (s *FramesStore) orderedWriteResult(res sql.Result, frameID string) error {
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected > 0 {
		return nil
	}
	// Zero rows: the frame is gone, or the guard refused a stale status.
	var one int
	if err := s.db.QueryRow(`SELECT 1 FROM agent_frames WHERE frame_id = ?`, frameID).Scan(&one); err != nil {
		return err // sql.ErrNoRows when the frame is gone
	}
	return ErrHookOutOfOrder
}

// StatusSetAfter reports whether a hook that arrived after seq already set the frame's status. A missing frame is false.
func (s *FramesStore) StatusSetAfter(frameID string, seq int64) (bool, error) {
	var after bool
	err := s.db.QueryRow(`SELECT status_seq > ? FROM agent_frames WHERE frame_id = ?`, seq, frameID).Scan(&after)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return after, err
}
