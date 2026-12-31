package store

import (
	"testing"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// #4448: a hook reads a frame, its parent is deleted, then it writes the old parent id back.

func parentGoneFrame(pid int, parentID string) Frame {
	return Frame{
		PaneID: "%5", AgentType: "cc", PID: pid, PPID: 1, ProcessStartTime: "t",
		ParentFrameID: parentID, Status: agentpkg.StatusRunning, StatusSeq: 1,
		StartedAt: 10, LastSeenAt: 10, Verified: true,
	}
}

// seedParentAndChild returns a parent and the child as a hook would have read it, linked to that parent.
func seedParentAndChild(t *testing.T, s *FramesStore) (parent, child Frame) {
	t.Helper()
	parent, err := s.Upsert(parentGoneFrame(100, ""))
	if err != nil {
		t.Fatalf("parent: %v", err)
	}
	child, err = s.Upsert(parentGoneFrame(200, parent.FrameID))
	if err != nil {
		t.Fatalf("child: %v", err)
	}
	return parent, child
}

func newerHook(f Frame) Frame {
	f.Status, f.StatusSeq, f.LastSeenAt = agentpkg.StatusIdle, 2, 20
	return f
}

func wantWritten(t *testing.T, s *FramesStore, pid int, parentID string) {
	t.Helper()
	got, err := s.GetByIdentity("%5", pid, "t")
	if err != nil || got == nil {
		t.Fatalf("GetByIdentity: %v %v", got, err)
	}
	var seq int64
	var isRoot int
	if err := s.db.QueryRow(`SELECT status_seq, is_root FROM agent_frames WHERE frame_id = ?`, got.FrameID).Scan(&seq, &isRoot); err != nil {
		t.Fatalf("read row: %v", err)
	}
	if got.Status != agentpkg.StatusIdle || seq != 2 || got.LastSeenAt != 20 || got.ParentFrameID != parentID || isRoot != 0 {
		t.Fatalf("status=%q seq=%d last_seen=%d parent=%q is_root=%d, want idle 2 20 %q 0",
			got.Status, seq, got.LastSeenAt, got.ParentFrameID, isRoot, parentID)
	}
}

func TestFramesStore_WriteBackAfterParent(t *testing.T) {
	writers := map[string]func(s *FramesStore, read Frame) error{
		"UpdateHookPath": func(s *FramesStore, read Frame) error { return s.UpdateHookPath(newerHook(read)) },
		"UpsertIfUnchanged": func(s *FramesStore, read Frame) error {
			_, _, err := s.UpsertIfUnchanged(newerHook(read), read.LastSeenAt)
			return err
		},
		"Upsert conflict": func(s *FramesStore, read Frame) error {
			_, err := s.Upsert(newerHook(read))
			return err
		},
	}
	for name, write := range writers {
		for _, gone := range []bool{true, false} {
			state := map[bool]string{true: " gone", false: " kept"}[gone]
			t.Run(name+state, func(t *testing.T) {
				s := openTestFramesStore(t)
				parent, child := seedParentAndChild(t, s)
				want := parent.FrameID
				if gone {
					if err := s.Delete(parent.FrameID); err != nil {
						t.Fatalf("delete parent: %v", err)
					}
					want = ""
				}
				if err := write(s, child); err != nil {
					t.Fatalf("write: %v", err)
				}
				wantWritten(t, s, 200, want)
			})
		}
	}
}

func TestFramesStore_UpsertWithGoneParent(t *testing.T) {
	t.Run("insert", func(t *testing.T) {
		s := openTestFramesStore(t)
		if _, err := s.Upsert(newerHook(parentGoneFrame(200, "gone"))); err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		wantWritten(t, s, 200, "")
	})
	t.Run("conflict with a root row", func(t *testing.T) {
		s := openTestFramesStore(t)
		root, err := s.Upsert(parentGoneFrame(200, ""))
		if err != nil {
			t.Fatalf("seed: %v", err)
		}
		root.ParentFrameID = "gone"
		if _, err := s.Upsert(newerHook(root)); err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		wantWritten(t, s, 200, "")
	})
}
