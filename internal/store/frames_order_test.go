package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// seedStatusSeq seeds a frame whose status was set by the hook numbered 5.
func seedStatusSeq(t *testing.T, s *FramesStore) Frame {
	t.Helper()
	f := seedIdentityFrame(t, s, "S1", "/w")
	if err := hookWrite(s, f, agentpkg.StatusWaiting, 5, 100); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetByIdentity(f.PaneID, f.PID, f.ProcessStartTime)
	if err != nil || got == nil {
		t.Fatalf("GetByIdentity: %v %v", got, err)
	}
	return *got
}

func TestWholeRowWrites_OrderStatusByArrival(t *testing.T) {
	writers := map[string]func(*testing.T, *FramesStore, Frame){
		"Upsert": func(t *testing.T, s *FramesStore, f Frame) {
			if _, err := s.Upsert(f); err != nil {
				t.Fatal(err)
			}
		},
		"UpsertIfUnchanged": func(t *testing.T, s *FramesStore, f Frame) {
			seen := f.LastSeenAt
			f.LastSeenAt++
			if ok, _, err := s.UpsertIfUnchanged(f, seen); err != nil || !ok {
				t.Fatalf("ok=%v err=%v", ok, err)
			}
		},
	}
	cases := []struct {
		name string
		seq  int64
		want agentpkg.Status
	}{
		{"older", 4, agentpkg.StatusWaiting},
		{"equal", 5, agentpkg.StatusRunning},
		{"newer", 6, agentpkg.StatusRunning},
		{"unnumbered", 0, agentpkg.StatusRunning},
	}
	for name, write := range writers {
		for _, c := range cases {
			t.Run(name+"/"+c.name, func(t *testing.T) {
				s := openTestFramesStore(t)
				f := seedStatusSeq(t, s)
				f.Status, f.StatusSeq = agentpkg.StatusRunning, c.seq
				f.Subagents = []agentpkg.SubagentRef{{ID: "sub"}}
				write(t, s, f)
				wantStatus(t, s, f, c.want)
				got, err := s.GetByIdentity(f.PaneID, f.PID, f.ProcessStartTime)
				if err != nil || len(got.Subagents) != 1 {
					t.Fatalf("subagents not written: %+v %v", got, err)
				}
				// status_seq never moves back, whatever was written.
				if after, err := s.StatusSetAfter(f.FrameID, max(c.seq, 5)-1); err != nil || !after {
					t.Fatalf("status_seq moved back: %v %v", after, err)
				}
			})
		}
	}
}

func TestStatusSetAfter(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedStatusSeq(t, s)
	for _, c := range []struct {
		id   string
		seq  int64
		want bool
	}{{f.FrameID, 4, true}, {f.FrameID, 5, false}, {"gone", 0, false}} {
		if got, err := s.StatusSetAfter(c.id, c.seq); err != nil || got != c.want {
			t.Fatalf("StatusSetAfter(%q, %d) = %v %v, want %v", c.id, c.seq, got, err, c.want)
		}
	}
}

// seedStarted seeds a root frame whose latest SessionStart was numbered 5.
func seedStarted(t *testing.T, s *FramesStore) Frame {
	t.Helper()
	f := seedIdentityFrame(t, s, "S1", "/w")
	f.StartSeq = 5
	if _, err := s.Upsert(f); err != nil {
		t.Fatal(err)
	}
	if err := s.SetTmuxInstance(f.FrameID, "111:1700"); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestClaimEnd_AnEndOlderThanTheSessionStartClaimsNothing(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedStarted(t, s)
	for _, end := range []*RunEnd{nil, {Code: "abc123", EndedAt: 9, Seq: 4}} {
		if ok, err := s.ClaimEnd(f.FrameID, "S1", end); err != nil || ok {
			t.Fatalf("end %+v: ok=%v err=%v, want not claimed", end, ok, err)
		}
	}
	if mustLastRun(t, s, "abc123") != nil {
		t.Fatal("a refused end recorded a last run")
	}
	if ok, err := s.ClaimEnd(f.FrameID, "S1", &RunEnd{Code: "abc123", EndedAt: 9, Seq: 6}); err != nil || !ok {
		t.Fatalf("newer end: ok=%v err=%v", ok, err)
	}
	if mustLastRun(t, s, "abc123") == nil {
		t.Fatal("a claimed end recorded nothing")
	}
}

func TestClaimEnd_TheSweepIgnoresTheSessionStartNumber(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedStarted(t, s)
	if ok, err := s.ClaimEnd(f.FrameID, "", nil); err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
}

func TestSessionStartSeq_OnlyGrows(t *testing.T) {
	s := openTestFramesStore(t)
	f := seedStarted(t, s)
	want := func(n int64) {
		t.Helper()
		var got int64
		if err := s.db.QueryRow(`SELECT session_start_seq FROM agent_frames WHERE frame_id = ?`, f.FrameID).Scan(&got); err != nil || got != n {
			t.Fatalf("session_start_seq = %d %v, want %d", got, err, n)
		}
	}
	write := func(n int64) {
		t.Helper()
		f.StartSeq = n
		got, err := s.Upsert(f)
		if err != nil {
			t.Fatal(err)
		}
		got.StartSeq = n
		if ok, _, err := s.UpsertIfUnchanged(got, got.LastSeenAt); err != nil || !ok {
			t.Fatalf("ok=%v err=%v", ok, err)
		}
	}
	write(3)
	want(5)
	write(0)
	want(5)
	write(8)
	want(8)
	f.StartSeq = 9
	if ok, _, err := s.UpsertIfUnchanged(f, f.LastSeenAt); err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	want(9)
}

func TestMigrateFramesDB_OldRowStillEndsOnSessionEnd(t *testing.T) {
	events := openTestAgentEventStore(t)
	seedPreIdentitySchema(t, events.db)
	s, err := events.Frames()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateSessionIdentity("old-frame", "S1", "/w", s.NextIdentitySeq()); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.ClaimEnd("old-frame", "S1", &RunEnd{Seq: s.NextIdentitySeq()}); err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
}

// session_start_seq alone may hold the highest number after a restart.
func TestNextIdentitySeq_ResumesAboveSessionStartSeq(t *testing.T) {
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
	f := seedIdentityFrame(t, s, "S1", "/w")
	if _, err := s.db.Exec(`UPDATE agent_frames SET session_start_seq = 5000`); err != nil {
		t.Fatal(err)
	}
	events.Close()
	events, s = open()
	defer events.Close()

	start := s.NextIdentitySeq()
	if start <= 5000 {
		t.Fatalf("NextIdentitySeq = %d after a restart, want > 5000", start)
	}
	seen := f.LastSeenAt
	f.Status, f.StatusSeq, f.StartSeq, f.LastSeenAt = agentpkg.StatusRunning, start, start, 100
	if ok, _, err := s.UpsertIfUnchanged(f, seen); err != nil || !ok {
		t.Fatalf("SessionStart: ok=%v err=%v", ok, err)
	}
	wantStatus(t, s, f, agentpkg.StatusRunning)
	if err := hookWrite(s, f, agentpkg.StatusWaiting, s.NextIdentitySeq(), 200); err != nil {
		t.Fatalf("hook: %v", err)
	}
	wantStatus(t, s, f, agentpkg.StatusWaiting)
	if ok, err := s.ClaimEnd(f.FrameID, "S1", &RunEnd{Seq: s.NextIdentitySeq()}); err != nil || !ok {
		t.Fatalf("SessionEnd: ok=%v err=%v", ok, err)
	}
}

func TestUpdateStatusAndLastSeen_OnlyOverTheRowItRead(t *testing.T) {
	s := openTestFramesStore(t)
	base := seedStatusSeq(t, s)
	if err := s.UpdateStatusAndLastSeen(base, agentpkg.StatusIdle, 200); err != nil {
		t.Fatalf("unchanged row: %v", err)
	}
	wantStatus(t, s, base, agentpkg.StatusIdle)
	// The status moved under the same seq, then a newer hook kept the status.
	if err := s.UpdateStatusAndLastSeen(base, agentpkg.StatusError, 300); !errors.Is(err, ErrHookOutOfOrder) {
		t.Fatalf("moved status: %v, want ErrHookOutOfOrder", err)
	}
	if err := hookWrite(s, base, agentpkg.StatusWaiting, 6, 300); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateStatusAndLastSeen(base, agentpkg.StatusError, 400); !errors.Is(err, ErrHookOutOfOrder) {
		t.Fatalf("moved seq: %v, want ErrHookOutOfOrder", err)
	}
	wantStatus(t, s, base, agentpkg.StatusWaiting)
	base.FrameID = "gone"
	if err := s.UpdateStatusAndLastSeen(base, agentpkg.StatusError, 500); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing frame: %v, want sql.ErrNoRows", err)
	}
}
