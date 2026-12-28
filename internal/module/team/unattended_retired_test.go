package teammod

import (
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
