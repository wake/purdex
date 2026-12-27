// internal/module/team/pause_resume_test.go — what is left of leaving a pause: the outbox's reask send (the store and outbox go in 6a-5).
package teammod

import (
	"testing"

	"github.com/google/uuid"

	"github.com/wake/purdex/internal/team"
)

// A reask row goes out as a flow message from the session's own inbox, its text the control line, and is then deleted.
// Mutation gate: drop the reask kind from the outbox's switch → the row is dropped unsent (red).
func TestResume_TheOutboxSendsTheReaskControlAsAFlowMessage(t *testing.T) {
	f := newFixture(t)
	flow, _ := f.outboxWorld()
	id := uuid.NewString()
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_outbox (session_id, kind, text, reask_id, created_at) VALUES ('sid-1', ?, ?, ?, 500)`,
		team.PauseOutboxReask, team.PauseReaskControlPrefix+id, id); err != nil {
		t.Fatal(err)
	}
	f.m.drainPauseOutbox()
	got := flow.sentTexts()
	if len(got) != 1 || got[0] != "h/_abc123|/tmp/10.sock|"+team.PauseReaskControlPrefix+id || len(f.outbox()) != 0 {
		t.Fatalf("flow sends = %q, outbox = %+v", got, f.outbox())
	}
}

// The token update and the row's delete are one transaction: when the token cannot be updated the sent reask stays in the outbox
// (it will be sent again) and the token stays protected from pruning.
// Mutation gate: delete the row even when the token update failed → the row is gone, the token unprotected (red).
func TestResume_AReaskWhoseTokenCannotBeTouchedStaysInTheOutbox(t *testing.T) {
	f := newFixture(t)
	f.outboxWorld()
	id := uuid.NewString()
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_outbox (session_id, kind, text, reask_id, created_at) VALUES ('sid-1', ?, ?, ?, 500)`,
		team.PauseOutboxReask, team.PauseReaskControlPrefix+id, id); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.db.Exec(`DROP TABLE pause_release_tokens`); err != nil { // the update will fail
		t.Fatal(err)
	}
	f.m.drainPauseOutbox()
	if rows := f.outbox(); len(rows) != 1 {
		t.Fatalf("outbox = %+v, want the reask kept for a repeat", rows)
	}
}
