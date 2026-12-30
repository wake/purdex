package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	agentpkg "github.com/wake/purdex/internal/agent"
)

func hookWrite(s *FramesStore, f Frame, status agentpkg.Status, seq, seen int64) error {
	f.Status, f.StatusSeq, f.LastSeenAt = status, seq, seen
	return s.UpdateHookPath(f)
}

func wantStatus(t *testing.T, s *FramesStore, f Frame, want agentpkg.Status) {
	t.Helper()
	got, err := s.GetByIdentity(f.PaneID, f.PID, f.ProcessStartTime)
	if err != nil || got == nil {
		t.Fatalf("GetByIdentity: %v %v", got, err)
	}
	if got.Status != want {
		t.Fatalf("status = %q, want %q", got.Status, want)
	}
}

func TestUpdateHookPath_OrdersByArrivalNotByTime(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedIdentityFrame(t, s, "", "")
	if err := hookWrite(s, f, agentpkg.StatusIdle, 2, 100); err != nil {
		t.Fatal(err)
	}
	if err := hookWrite(s, f, agentpkg.StatusRunning, 1, 200); !errors.Is(err, ErrHookOutOfOrder) {
		t.Fatalf("older hook with a later time: err = %v, want ErrHookOutOfOrder", err)
	}
	wantStatus(t, s, f, agentpkg.StatusIdle)
	f.FrameID = "gone"
	if err := hookWrite(s, f, agentpkg.StatusRunning, 3, 300); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing frame: err = %v, want sql.ErrNoRows", err)
	}
}

// A release is written under its ask's number, so that number cannot write the
// waiting again once the row left it. A row still waiting is the same hook
// writing twice; any other status, and unnumbered writes, pass on equality.
func TestUpdateHookPath_WaitingNeedsAHigherNumber(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedIdentityFrame(t, s, "", "")
	for _, w := range []struct {
		status  agentpkg.Status
		seq     int64
		refused bool
		want    agentpkg.Status
	}{
		{agentpkg.StatusWaiting, 0, false, agentpkg.StatusWaiting}, // both numbers 0
		{agentpkg.StatusIdle, 2, false, agentpkg.StatusIdle},
		{agentpkg.StatusWaiting, 2, true, agentpkg.StatusIdle},
		{agentpkg.StatusRunning, 2, false, agentpkg.StatusRunning},
		{agentpkg.StatusWaiting, 3, false, agentpkg.StatusWaiting}, // the row's number is smaller
		{agentpkg.StatusWaiting, 3, false, agentpkg.StatusWaiting}, // equal, still waiting
	} {
		if err := hookWrite(s, f, w.status, w.seq, 100); errors.Is(err, ErrHookOutOfOrder) != w.refused || (!w.refused && err != nil) {
			t.Fatalf("%s at %d: err = %v, want refused %v", w.status, w.seq, err, w.refused)
		}
		wantStatus(t, s, f, w.want)
	}
}

// The writers that set a status without being a hook leave status_seq alone, so
// a hook in flight across them still lands however far they moved last_seen_at.
func TestUpdateHookPath_NonHookWritersDoNotRefuseAHook(t *testing.T) {
	writers := map[string]func(*FramesStore, Frame) error{
		"UpdateStatusAndLastSeen": func(s *FramesStore, f Frame) error {
			return s.UpdateStatusAndLastSeen(f.FrameID, agentpkg.StatusRunning, 9999)
		},
		"UpsertIfUnchanged": func(s *FramesStore, f Frame) error {
			seen := f.LastSeenAt
			f.LastSeenAt = 9999
			ok, _, err := s.UpsertIfUnchanged(f, seen)
			if err == nil && !ok {
				return errors.New("conflict")
			}
			return err
		},
		"status-less hook": func(s *FramesStore, f Frame) error { return hookWrite(s, f, "", 50, 9999) },
	}
	for name, write := range writers {
		t.Run(name, func(t *testing.T) {
			s := openTestFramesStore(t)
			f := seedIdentityFrame(t, s, "", "")
			if err := write(s, f); err != nil {
				t.Fatal(err)
			}
			if err := hookWrite(s, f, agentpkg.StatusWaiting, 1, 100); err != nil {
				t.Fatalf("hook refused: %v", err)
			}
			wantStatus(t, s, f, agentpkg.StatusWaiting)
		})
	}
}

// A hook that says nothing about the status keeps the stored one, not the one
// its caller read earlier.
func TestUpdateHookPath_EmptyStatusKeepsTheStoredOne(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedIdentityFrame(t, s, "", "")
	if err := hookWrite(s, f, agentpkg.StatusWaiting, 5, 100); err != nil {
		t.Fatal(err)
	}
	if err := hookWrite(s, f, "", 1, 200); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, s, f, agentpkg.StatusWaiting)
}

// status_seq alone may hold the highest number: the counter must start above it
// after a restart, or every hook is refused until it climbs back.
func TestNextIdentitySeq_ResumesAboveStatusSeq(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.db")
	open := func() (*AgentEventStore, *FramesStore) {
		events, err := OpenAgentEvent(path)
		if err != nil {
			t.Fatal(err)
		}
		s, err := events.Frames()
		if err != nil {
			t.Fatal(err)
		}
		return events, s
	}
	events, s := open()
	f := seedIdentityFrame(t, s, "", "")
	if err := hookWrite(s, f, agentpkg.StatusIdle, 5000, 100); err != nil {
		t.Fatal(err)
	}
	events.Close()
	events, s = open()
	defer events.Close()
	seq := s.NextIdentitySeq()
	if seq <= 5000 {
		t.Fatalf("NextIdentitySeq = %d after a restart, want > 5000", seq)
	}
	if err := hookWrite(s, f, agentpkg.StatusRunning, seq, 200); err != nil {
		t.Fatalf("first hook after a restart refused: %v", err)
	}
	wantStatus(t, s, f, agentpkg.StatusRunning)
}

func TestMigrateFramesDB_AddsStatusSeq(t *testing.T) {
	events := openTestAgentEventStore(t)
	seedPreIdentitySchema(t, events.db)
	s, err := events.Frames()
	if err != nil {
		t.Fatal(err)
	}
	f, err := s.GetByIdentity("%9", 900, "S")
	if err != nil || f == nil {
		t.Fatalf("old row: %v %v", f, err)
	}
	if err := hookWrite(s, *f, agentpkg.StatusRunning, 1, 100); err != nil {
		t.Fatalf("first hook on a migrated row: %v", err)
	}
	wantStatus(t, s, *f, agentpkg.StatusRunning)
}
