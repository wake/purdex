package teammod

import (
	"errors"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// With the unattended switch on and the stored quota rule on (an older Mac App can still PUT both), an open self_relay card is
// never approved by the daemon: not by the boot's "unattended" step, not by the sweeper's tick, not by the switch being turned on.
// Mutation gate: let the unattended sweep approve self_relay again) -> the card is approved (red).
func TestUnattendedRetired_AnOpenSelfRelayCardIsNeverAutoApproved(t *testing.T) {
	for _, reask := range []bool{false, true} {
		name := "an ordinary card"
		if reask {
			name = "a leftover re-ask card"
		}
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			r := beginReq("sid-1")
			r.UsedPercentage = 75
			card := f.seedSelfCard(r) // a card an older daemon left open for a person
			retiredHostConfig(t, f)   // from here the real hostconfig is behind the readers, its stored rule on
			if reask {
				if _, err := f.m.store.db.Exec(`UPDATE approval_requests SET payload_json = json_set(payload_json, '$.reask', json('true'), '$.reask_id', '0b6f0c1e-8d3a-4c3e-9f1a-6b2d7e4a5c90') WHERE id = ?`, card.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			stillOpen := func(via string) {
				t.Helper()
				if got := f.row(card.RequestID).State; got != team.StateOpen {
					t.Fatalf("card after %s = %s, want open", via, got)
				}
			}

			f.unatt.set(true)
			f.skipRetiredStep() // the step that would cancel the card is not what is under test
			if err := f.m.bootReconcile(); err != nil {
				t.Fatal(err)
			}
			stillOpen("the boot")

			f.clock.Add(1000)
			f.m.tick()
			stillOpen("the tick")

			f.unatt.set(false)
			f.switchTo(true)
			stillOpen("switching the switch on")
		})
	}
}

// Approving a self_relay card an older daemon left open cancels it (the kind is retired, D9: its op follows), and the person's
// next /relay goes through. "Deny" on such a card is guarded by TestRelayApprovalCloseMovesTheOp.
// The card and the op are one transaction: when the op's write fails the card stays open and the click can be repeated.
// Mutation gates: give self_relay its old approve again -> 200, approved and claimed; close the card on its own (closeAs) ->
// 409 with the card already cancelled (red).
func TestUnattendedRetired_ApprovingAnOldSelfRelayCardCancelsIt(t *testing.T) {
	for name, manual := range map[string]bool{"an automatic card": false, "a manual card": true} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			r := beginReq("sid-1")
			r.Manual = manual
			card := f.seedSelfCard(r)
			f.m.store.beforeMemberOpMove = func() error { return errors.New("boom") }
			if code, body := f.decide(card.RequestID, "approve"); code != http.StatusInternalServerError {
				t.Fatalf("approve with the op's write failing = %d %s, want 500", code, body)
			}
			if a, op := f.row(card.RequestID), f.op(card.Op.ID); a.State != team.StateOpen || op.State != team.RelayAwaitingApproval || f.countOps("closed") != 0 {
				t.Fatalf("after the failure: card = %s, op = %s, closed events = %d, want open / awaiting_approval / 0", a.State, op.State, f.countOps("closed"))
			}
			f.m.store.beforeMemberOpMove = nil
			code, body := f.decide(card.RequestID, "approve")
			if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrUnsupportedKind {
				t.Fatalf("approve = %d %s, want 409 %s", code, body, team.ErrUnsupportedKind)
			}
			if a, op := f.row(card.RequestID), f.op(card.Op.ID); a.State != team.StateCancelled || op.State != team.RelayCancelled {
				t.Fatalf("card = %s, op = %s, want both cancelled", a.State, op.State)
			}
			if n := f.countOps("closed"); n != 1 {
				t.Fatalf("closed events = %d, want 1", n)
			}
			if out := f.personOpened("sid-1"); f.op(out.Op.ID).State != team.RelayClaimed {
				t.Fatalf("the next /relay: op %s, want claimed", f.op(out.Op.ID).State)
			}
		})
	}
}
