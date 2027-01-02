package conversation

import (
	"slices"
	"time"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// recalledRow is one row a recall took off Claude Code's queue, with the id the ledger knows it by (none for a message typed in
// the terminal, or one the ledger no longer holds).
type recalledRow struct {
	At          int64  `json:"at"`
	Text        string `json:"text"` // as Up pops it (trimQueued)
	ClientMsgID string `json:"client_msg_id,omitempty"`
}

// nameRows matches each row of the queue with a queued id that claimed that time and holds that very text (trailing whitespace
// aside; not normText, which pairs by words), one to one in queue order. The id's whole text is compared: cut as the header
// cuts it, it could trim to a shorter row (a row at the cap never gets here: recall_too_long).
// Read-only: the queue must be the one the caller's observe saw; a row that does not match is answered without an id.
func (l *stageLedger) nameRows(sid string, queue []ccnorm.Queued) []recalledRow {
	l.mu.Lock()
	defer l.mu.Unlock()
	var rows []*stageRow
	if s := l.sessions[sid]; s != nil {
		rows = s.sorted()
	}
	out := make([]recalledRow, len(queue))
	for i, q := range queue {
		out[i].At, out[i].Text = q.At, trimQueued(q.Text)
		j := slices.IndexFunc(rows, func(r *stageRow) bool {
			return r.stage == stageQueued && r.claim != nil && r.claim.at == q.At && r.text != "" && trimQueued(r.text) == out[i].Text
		})
		if j >= 0 {
			out[i].ClientMsgID = rows[j].id
			rows = slices.Delete(rows, j, j+1)
		}
	}
	return out
}

// recallIDs marks the ids a successful recall named as taken back; any other queued id is left to the next observe. It also ends
// lossy: the text that came back equalled the rows shown, so none was missing, and no message of the person's is queued now.
func (l *stageLedger) recallIDs(sid string, ids []string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.sessions[sid]
	if s == nil {
		return
	}
	s.lossy = false
	// A look that found rows gone while lossy judged nothing and is cached by revision: a new seq has the next one judge again,
	// also when no id below changes.
	l.gseq++
	s.seq = l.gseq
	for _, id := range ids {
		if r := s.rows[id]; r != nil {
			l.advanceLocked(s, r, stageRecalled, "", "", now)
		}
	}
}
