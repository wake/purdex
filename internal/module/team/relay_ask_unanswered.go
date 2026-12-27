package teammod

import (
	"database/sql"

	"github.com/wake/purdex/internal/team"
)

// leaveAskAcceptedIn ends the unanswered pause of a member whose open ask the lead's relay is accepting, in the op's transaction:
// called with the ask row's unanswered_at read BEFORE the accept's UPDATE.
func leaveAskAcceptedIn(tx *sql.Tx, sessionID string, now int64) error {
	return endUnansweredPauseIn(tx, sessionID, team.PauseResumedMemberAccepted, now)
}

// askAnswered is what follows a commit that may have resumed a member its unanswered ask had paused: the roster and the outbox.
// Both are cheap when nothing changed.
func (m *Module) askAnswered() {
	m.rosterChanged()
	m.kickPauseOutbox()
}
