package teammod

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
)

// RQ-2a tests: no path opens a member_relay row yet, so the rows are inserted at the store.

// awaitingMemberRelay makes a member team (sid-1 leads, sid-m1 is a live member whose mod said hello at 2) and, in
// the shape RQ-2b's create will write, an awaiting_approval member op with its open member_relay row.
func (f *fixture) awaitingMemberRelay(opID, rowID string) (team.RelayOp, team.Approval) {
	f.t.Helper()
	mr := f.memberTeam("2")
	return f.insertAwaitingMemberRelay(opID, rowID, team.RelayOp{HostID: "h:1", SessionID: mr.SessionID, Ref: mr.Ref, PID: mr.PID, PaneID: "%2", ProcStart: memStart,
		HandoffPath: "/p/" + opID + ".md"})
}

// insertAwaitingMemberRelay writes what an older daemon's gate left: base as an awaiting_approval member op of team uid(1) with its open
// member_relay row (the lead's pool is spent out). Nothing opens one now; the approve, recheck and boot paths still read them.
func (f *fixture) insertAwaitingMemberRelay(opID, rowID string, base team.RelayOp) (team.RelayOp, team.Approval) {
	f.t.Helper()
	now := f.clock.Load()
	op := base
	op.ID, op.Kind, op.TeamID, op.RequestID, op.State, op.CreatedAt, op.UpdatedAt = opID, team.RelayKindMember, uid(1), rowID, team.RelayAwaitingApproval, now, now
	row := team.Approval{ID: rowID, Kind: team.KindMemberRelay, HostID: "h:1", Origin: team.Origin{SessionID: "sid-1", Ref: "_abc123", PID: 10},
		Payload: []byte(`{"op_id":"` + opID + `"}`), State: team.StateOpen, CreatedAt: now, DeadlineAt: now + team.SelfRelayDeadlineS*1000, LeaseUntil: now + team.SelfRelayDeadlineS*1000}
	if err := f.m.store.CreateRelayOp(op); err != nil {
		f.t.Fatal(err)
	}
	if _, _, ins, err := f.m.store.Create(row, requestHash(team.KindMemberRelay, "sid-1", team.SelfRelayDeadlineS, row.Payload)); err != nil || !ins {
		f.t.Fatalf("insert row: %v %v", ins, err)
	}
	return op, row
}

func (f *fixture) setPool(sid string, pool int) {
	f.t.Helper()
	if _, _, err := f.m.store.SetRelayQuota(sid, nil, &pool, f.clock.Load(), "app"); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) poolLeft(sid string) int {
	f.t.Helper()
	q, _, err := f.m.store.RelayQuotaOf(sid)
	if err != nil {
		f.t.Fatal(err)
	}
	return q.MemberPoolLeft
}

// awaiting_approval leads to claimed or cancelled for a self op, to cancelled only for a member op. Mutation gate: let a
// member op awaiting → claimed → red.
func TestRelayTransitionOK_PerKindMatrix(t *testing.T) {
	states := []team.RelayState{team.RelayAwaitingApproval, team.RelayRequested, team.RelayClaimed, team.RelayWriting, team.RelayWritten,
		team.RelayCleared, team.RelayDone, team.RelayFailed, team.RelayCancelled}
	for _, kind := range []team.RelayKind{team.RelayKindSelf, team.RelayKindMember} {
		for _, from := range states {
			for _, to := range states {
				want := relayTransitions[from][to]
				if from == team.RelayAwaitingApproval {
					want = to == team.RelayCancelled || (kind == team.RelayKindSelf && to == team.RelayClaimed)
				}
				if got := relayTransitionOK(kind, from, to); got != want {
					t.Errorf("%s %s → %s = %v, want %v", kind, from, to, got, want)
				}
			}
		}
	}
	if !relayTransitionOK(team.RelayKindMember, team.RelayRequested, team.RelayFailed) {
		t.Error("a member op must still fail from requested")
	}
}

// Deny and the deadline: the op follows in the close's own transaction; a failing op move keeps the
// row open. Waiters wake. The lease equals the deadline, so an unrenewed row closes timeout, never abandoned.
func TestMemberRelay_ClosesMoveTheOpInTheSameTransaction(t *testing.T) {
	for _, c := range []struct {
		name   string
		close  func(f *fixture, row team.Approval)
		state  team.State
		reason string
	}{
		{"deny", func(f *fixture, row team.Approval) { f.decide(row.ID, "deny") }, team.StateDenied, team.RelayReasonDenied},
		{"timeout", func(f *fixture, row team.Approval) { f.clock.Add(600_001); f.m.tick() }, team.StateTimeout, team.RelayReasonTimeout},
	} {
		f := newFixture(t)
		op, row := f.awaitingMemberRelay(rid(140), rid(141))
		got := f.poll(op.ID, 5)
		waitFor(t, func() bool { return f.waitersOn(op.ID) == 1 })
		f.m.heldMu.Lock()
		f.m.heldQuota = map[string]struct{}{row.ID: {}}
		f.m.heldMu.Unlock()
		c.close(f, row)
		if f.rowState(row.ID) != c.state {
			t.Errorf("%s: row %s, want %s", c.name, f.rowState(row.ID), c.state)
		}
		if cur := f.op(op.ID); cur.State != team.RelayCancelled || cur.Reason != c.reason {
			t.Errorf("%s: op %+v", c.name, cur)
		}
		select {
		case <-got:
		case <-time.After(3 * time.Second):
			t.Errorf("%s: the close did not wake the op's long-poll", c.name)
		}
		f.m.heldMu.Lock()
		_, held := f.m.heldQuota[row.ID]
		f.m.heldMu.Unlock()
		if held {
			t.Errorf("%s: the closed row is still held", c.name)
		}
		if n := len(f.sender.calls()); n != 0 {
			t.Errorf("%s: %d control messages", c.name, n)
		}
	}
	// the op's move fails → the close rolls back, the row stays open
	f := newFixture(t)
	op, row := f.awaitingMemberRelay(rid(142), rid(143))
	f.m.store.beforeMemberOpMove = func() error { return errors.New("boom") }
	if code, _ := f.decide(row.ID, "deny"); code == http.StatusOK {
		t.Fatal("a deny whose op move failed answered 200")
	}
	f.m.store.beforeMemberOpMove = nil
	if f.rowState(row.ID) != team.StateOpen || f.op(op.ID).State != team.RelayAwaitingApproval {
		t.Fatalf("row %s, op %s", f.rowState(row.ID), f.op(op.ID).State)
	}
}
