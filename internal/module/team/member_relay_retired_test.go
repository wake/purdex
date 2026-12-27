package teammod

import (
	"net/http"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
)

// 7-1b: nobody approves a member relay any more. What stays is the boot's resend of the control message for a `requested` member
// op (a lead's relay of a member), and the boot's verdict on an old op that was left awaiting approval.

// The boot sends a `requested` local member op its control message again (idempotent: the claim is a compare-and-set).
// A guard: it was red-proof only through the boot test that is gone with the card.
func TestMemberRelayBoot_ARequestedOpIsSentItsControlAgain(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("2")
	f.createRelay(rid(186), "/tmp/10.sock", "_mem001")
	waitFor(t, func() bool { return len(f.sender.calls()) == 1 })
	f.m.reconcileRelays()
	waitFor(t, func() bool { return len(f.sender.calls()) == 2 })
}

// An op left awaiting approval whose card is already approved (a restored old backup): nobody approves a member relay any
// more, so the op is cancelled{abandoned}, not requested.
func TestMemberRelayBoot_AnAwaitingOpOfAnApprovedCardIsCancelled(t *testing.T) {
	f := newFixture(t)
	op, row := f.awaitingMemberRelay(rid(300), rid(301))
	f.m.store.db.Exec(`UPDATE approval_requests SET state = 'approved' WHERE id = ?`, row.ID)
	f.m.reconcileRelays()
	if cur := f.op(op.ID); cur.State != team.RelayCancelled || cur.Reason != team.RelayReasonAbandoned {
		t.Fatalf("op = %+v, want cancelled{abandoned}", cur)
	}
	time.Sleep(60 * time.Millisecond)
	if n := len(f.sender.calls()); n != 0 {
		t.Fatalf("%d control messages for a cancelled op", n)
	}
}

// The same for a member of another host: the op is not forwarded, no `relay` command is queued.
func TestMemberRelayBoot_ARemoteAwaitingOpOfAnApprovedCardIsNotForwarded(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	op, row := f.insertAwaitingMemberRelay(fwdOp, rid(701), team.RelayOp{HostID: "hostM", SessionID: "sid-abc12", Ref: remoteRef, PID: 42})
	f.m.store.db.Exec(`UPDATE approval_requests SET state = 'approved' WHERE id = ?`, row.ID)
	f.m.reconcileRelays()
	if cur := f.op(op.ID); cur.State != team.RelayCancelled || cur.Reason != team.RelayReasonAbandoned {
		t.Fatalf("op = %+v, want cancelled{abandoned}", cur)
	}
	if n := len(f.relayCommands()); n != 0 {
		t.Fatalf("%d relay commands queued for a cancelled op", n)
	}
}

// The boot does not read the card: an op left awaiting approval is cancelled even while its card is still open (the
// retired step that closes the cards failed), so no failed read can leave it counted in relays_active. That card closes later
// without touching the op (moveOpWithRowIn leaves an op that no longer awaits).
func TestMemberRelayBoot_AnAwaitingOpOfAStillOpenCardIsCancelledAndTheCardClosesLater(t *testing.T) {
	f := newFixture(t)
	op, row := f.awaitingMemberRelay(rid(310), rid(311))
	f.m.reconcileRelays()
	if cur := f.op(op.ID); cur.State != team.RelayCancelled || cur.Reason != team.RelayReasonAbandoned {
		t.Fatalf("op = %+v, want cancelled{abandoned}", cur)
	}
	after, won, err := f.m.closeAs(row.ID, Close{State: team.StateTimeout, DecidedAt: f.m.now()})
	if err != nil || !won || after.State != team.StateTimeout {
		t.Fatalf("closing the card later: %+v won=%v err=%v", after, won, err)
	}
	if cur := f.op(op.ID); cur.State != team.RelayCancelled || cur.Reason != team.RelayReasonAbandoned {
		t.Fatalf("op after the card closed = %+v, want it untouched", cur)
	}
}

// A person clicking approve on an old member_relay card no longer starts the relay.
func TestMemberRelayCard_AnApproveClickDoesNotRequestTheOp(t *testing.T) {
	f := newFixture(t)
	op, row := f.awaitingMemberRelay(rid(310), rid(311))
	// member_relay is retired: nothing can approve it, so the click cancels the card and its op (409 unsupported_kind)
	code, body := f.decide(row.ID, "approve")
	if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrUnsupportedKind {
		t.Fatalf("approve: %d %s, want 409 unsupported_kind", code, body)
	}
	if cur := f.op(op.ID); cur.State != team.RelayCancelled || f.rowState(row.ID) != team.StateCancelled {
		t.Fatalf("op = %+v, row %s: want both cancelled", cur, f.rowState(row.ID))
	}
	time.Sleep(60 * time.Millisecond)
	if n := len(f.sender.calls()); n != 0 {
		t.Fatalf("%d control messages", n)
	}
}
