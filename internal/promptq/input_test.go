package promptq

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
)

// P2a-2 B2: a fill refused for what the composer holds hands that text to the waiting request only; a repeat, Lookup and the
// tombstone keep the reason (the same one as the first answer) and never the text; the job's expect does not outlive it.
func TestFill_TheComposersTextReachesOnlyTheWaitingRequest(t *testing.T) {
	for _, c := range []struct{ held, reason string }{
		{"draft zq7", "input_not_empty"},
		{"look [Image #1]", "input_has_attachment"},
		{"[Pasted text #2 +4 lines]", "input_has_attachment"},
		{"a [...Truncated text #3 +9 lines...] b", "input_has_attachment"},
		{"[Image #] and [Pasted text]", "input_not_empty"},
	} {
		t.Run(c.held, func(t *testing.T) {
			q, _ := newQ(t)
			ch := make(chan answer, 1)
			go func() {
				r, err := q.SubmitFill(context.Background(), "s1", "c1", "msg", "seen")
				ch <- answer{r, err}
			}()
			j := next(t, q, "mod1", "s1")
			assert.Equal(t, "seen", j.Expect)
			assert.NoError(t, q.Result("mod1", j.ID, Outcome{Status: Dropped, Reason: "input_not_empty", Text: c.held, Truncated: true}))
			r := take(t, ch)
			assert.Equal(t, []any{c.reason, c.held, true}, []any{r.Reason, r.Text, r.Truncated}, "the first answer")

			none := []any{c.reason, "", false}
			row, _ := q.Lookup("c1")
			assert.Equal(t, none, []any{row.Reason, row.Text, row.Truncated}, "lookup")
			again, _ := q.SubmitFill(context.Background(), "s1", "c1", "msg", "seen")
			assert.Equal(t, none, []any{again.Reason, again.Text, again.Truncated}, "repeat")

			q.mu.Lock()
			assert.Empty(t, q.ledger["c1"].job.Expect, "expect after the row settled")
			assert.Equal(t, []any{"", "", false}, []any{q.ledger["c1"].res.Text, q.ledger["c1"].input, q.ledger["c1"].cut}, "kept after the waiter took it")
			q.evict("c1", q.ledger["c1"])
			q.mu.Unlock()
			tomb, _ := q.Lookup("c1")
			assert.Equal(t, none, []any{tomb.Reason, tomb.Text, tomb.Truncated}, "tombstone")
		})
	}
}

// A report that arrives after the waiting request left is not kept anywhere.
func TestFill_TheComposersTextIsNotKeptForACallerThatLeft(t *testing.T) {
	q, _ := newQ(t)
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan answer, 1)
	go func() {
		r, err := q.SubmitFill(ctx, "s1", "c1", "msg", "")
		ch <- answer{r, err}
	}()
	j := next(t, q, "mod1", "s1")
	cancel()
	assert.Equal(t, "client_gone", take(t, ch).Reason)
	assert.NoError(t, q.Result("mod1", j.ID, Outcome{Status: Dropped, Reason: "input_not_empty", Text: "draft zq7", Truncated: true}))
	q.mu.Lock()
	defer q.mu.Unlock()
	e := q.ledger["c1"]
	assert.Equal(t, []any{"input_not_empty", "", "", false}, []any{e.res.Reason, e.res.Text, e.input, e.cut})
}
