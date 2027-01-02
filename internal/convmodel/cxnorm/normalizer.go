// Package cxnorm turns a Codex rollout file into a convmodel.Conversation
// (spec 2026-12-30 P3a). The event_msg rows are the source; response_item rows
// are a second record of the same things and are not read.
//
// Its golden cases (testdata/conversation/v1/codex-rollout) are tested in
// ccnorm's directory: after a change here run ./internal/convmodel/...
package cxnorm

import (
	"bytes"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/wake/purdex/internal/convmodel"
)

// Options configures a Normalizer.
type Options struct {
	SessionID string // fills key.session_id
}

// Stats counts what the normalizer saw and left out.
type Stats struct {
	Lines, BadJSON, Replayed int
	Skipped                  map[string]int // by reason
}

const (
	maxSkipKeys  = 64      // distinct reasons built from file values; later new ones count as "other"
	maxSkipKey   = 256     // bytes of one such reason
	maxLineBytes = 8 << 20 // a longer line is not parsed
	maxID        = 256     // bytes of a turn, item or agent id; ids go out as they are, so a longer one is not cut
)

// Normalizer builds a convmodel.Conversation from one rollout file, fed line
// by line from offset 0. Feed, Skip and Next behave as on ccnorm.Normalizer.
//
// Not safe for concurrent use.
type Normalizer struct {
	opts    Options
	next    int64
	live    bool
	stats   Stats
	dynKeys map[string]struct{}

	readable       bool   // the first row was a paginated session_meta
	inheritedUntil *int64 // rows with a lower ordinal are copies of the parent's history
	at             int64  // time of the last event_msg row that had a readable one

	turns  []*turnRec
	turnAt map[string]int     // turn id → index in turns
	itemAt map[string]itemLoc // item id → where it lives; ids are unique across turns
	agents map[string]*agentRec

	usage    *convmodel.Usage
	settings *convmodel.Settings
	outTotal *int64 // the last cumulative output count

	pend []convmodel.Change // changes of the current feed
}

type turnRec struct {
	t      convmodel.Turn
	lastAt int64    // time of the last row that belonged to the turn
	end    *turnEnd // the last end row, nil without one
}

type turnEnd struct {
	at       int64
	outcome  convmodel.Outcome
	err      *convmodel.TurnError
	duration *int64
}

type itemLoc struct{ turn, item int }

// New returns a live normalizer.
func New(o Options) *Normalizer {
	return &Normalizer{
		opts:    o,
		live:    true,
		stats:   Stats{Skipped: map[string]int{}},
		dynKeys: map[string]struct{}{},
		turnAt:  map[string]int{},
		itemAt:  map[string]itemLoc{},
		agents:  map[string]*agentRec{},
	}
}

// Feed adds one complete line (no '\n') whose first byte is at offset. A line
// below Next is a replay and ignored; one beyond it is refused with
// convmodel.ErrGap. It never panics, whatever the bytes.
func (n *Normalizer) Feed(offset int64, line []byte) ([]convmodel.Change, error) {
	if ok, err := n.expected(offset); !ok {
		return nil, err
	}
	n.next += int64(len(line)) + 1
	n.stats.Lines++
	if len(line) > maxLineBytes {
		n.skip("line:oversize")
		return nil, nil
	}
	n.row(offset, line)
	return n.flush(), nil
}

// Skip advances past a line of length bytes that the caller did not read
// because it is over the line cap.
func (n *Normalizer) Skip(offset, length int64) error {
	if ok, err := n.expected(offset); !ok {
		return err
	}
	n.next += length + 1
	n.stats.Lines++
	n.skip("line:oversize")
	return nil
}

// expected reports whether offset is the next expected one.
func (n *Normalizer) expected(offset int64) (bool, error) {
	switch {
	case offset < n.next:
		n.stats.Replayed++
		return false, nil
	case offset > n.next:
		return false, fmt.Errorf("%w: line at %d, next expected %d", convmodel.ErrGap, offset, n.next)
	}
	return true, nil
}

// Next is the offset the next line must have.
func (n *Normalizer) Next() int64 { return n.next }

// Segment does nothing: Codex keeps a conversation in one file.
func (n *Normalizer) Segment(bool) {}

// MarkInterrupted does nothing: the provider is read-only.
func (n *Normalizer) MarkInterrupted(int64) []convmodel.Change { return nil }

// Header has no title or queued messages.
func (n *Normalizer) Header() (string, *convmodel.Usage, []convmodel.Queued) { return "", n.usage, nil }

// HiddenQueued is 0: a rollout has no queue.
func (n *Normalizer) HiddenQueued() int { return 0 }

// QueuedNotices is 0: a rollout has no queue.
func (n *Normalizer) QueuedNotices() int { return 0 }

// QueueCut is false: a rollout has no queue.
func (n *Normalizer) QueueCut() bool { return false }

// Settings is what the last turn_context said, nil when nothing.
func (n *Normalizer) Settings() *convmodel.Settings { return n.settings }

// SetLive says whether the session is still live (the default), and returns
// the turns that changed, with Offset -1.
func (n *Normalizer) SetLive(live bool) []convmodel.Change {
	n.live = live
	if len(n.turns) > 0 {
		n.settle(len(n.turns)-1, -1)
	}
	return n.flush()
}

// Conversation returns a deep copy of the model.
func (n *Normalizer) Conversation() convmodel.Conversation {
	c := convmodel.Conversation{
		Key:      convmodel.Key{Provider: "codex", SessionID: n.opts.SessionID},
		Provider: "codex",
		Usage:    cloneUsage(n.usage),
		Settings: clonePtr(n.settings),
		Turns:    make([]convmodel.Turn, len(n.turns)),
	}
	for i, tr := range n.turns {
		c.Turns[i] = convmodel.CloneTurn(tr.t)
	}
	return c
}

// Stats returns a copy of the counters.
func (n *Normalizer) Stats() Stats {
	s := n.stats
	s.Skipped = maps.Clone(s.Skipped)
	return s
}

func (n *Normalizer) skip(reason string) { n.stats.Skipped[reason]++ }

// skipDyn counts a reason built from a value in the file, keeping the map small.
func (n *Normalizer) skipDyn(reason string) {
	reason, _ = convmodel.CapText(reason, maxSkipKey)
	if _, known := n.dynKeys[reason]; !known {
		if len(n.dynKeys) >= maxSkipKeys {
			reason = "other"
		} else {
			n.dynKeys[reason] = struct{}{}
		}
	}
	n.skip(reason)
}

func (n *Normalizer) row(off int64, line []byte) {
	var r rawRow
	line = bytes.TrimSpace(line)
	ok := len(line) > 0 && line[0] == '{' && decode(line, &r)
	// Only the first line of the file can make it readable.
	if n.stats.Lines == 1 && r.Type == "session_meta" {
		var m rawMeta
		decode(r.Payload, &m)
		n.readable, n.inheritedUntil = m.HistoryMode == "paginated", m.InheritedUntil.p
		if n.readable {
			return
		}
	}
	switch {
	case !ok:
		n.stats.BadJSON++
	case !n.readable:
		n.skip("history:unsupported")
	case n.inheritedUntil != nil && r.Ordinal.p != nil && *r.Ordinal.p < *n.inheritedUntil:
		n.skip("inherited")
	case r.Type == "turn_context":
		n.turnContext(r.Payload)
	case r.Type != "event_msg":
		n.skipDyn("type:" + r.Type)
	default:
		var e rawEvent
		decode(r.Payload, &e)
		var it rawItem
		if e.Type == "item_completed" {
			decode(e.Item, &it)
		}
		// before the row's time counts: such a row leaves nothing behind
		if what := longID(&e, &it); what != "" {
			n.skip(what + ":oversize")
			return
		}
		if t, err := time.Parse(time.RFC3339, r.Timestamp); err == nil {
			n.at = t.UnixMilli()
		}
		switch e.Type {
		case "task_started", "task_complete", "turn_aborted":
			n.taskRow(off, &e)
		case "item_completed":
			n.itemRow(off, &e, it)
		case "token_count":
			n.tokenCount(off, r.Payload)
		default:
			n.skipDyn("event:" + e.Type)
		}
	}
}

// longID names the id of the row that is over maxID, "" when none is.
func longID(e *rawEvent, r *rawItem) string {
	switch {
	case len(e.TurnID) > maxID:
		return "turn_id"
	case len(r.ID) > maxID:
		return "item_id"
	case r.Type == "SubAgentActivity" && len(r.AgentID) > maxID:
		return "agent_id"
	}
	return ""
}

func (n *Normalizer) taskRow(off int64, e *rawEvent) {
	if e.TurnID == "" {
		n.skip("task:no_turn_id")
		return
	}
	i, seen := n.turnAt[e.TurnID]
	if !seen {
		i = n.openTurn(e.TurnID, off)
	}
	tr := n.turns[i]
	if e.Type != "task_started" {
		end := &turnEnd{at: n.at, outcome: convmodel.OutcomeDone, duration: e.DurationMS.p}
		terr := turnError(e.Error)
		switch {
		case e.Type == "turn_aborted" && e.Reason != "budget_limited":
			end.outcome = convmodel.OutcomeInterrupted
		case e.Type == "turn_aborted" || terr != nil:
			end.outcome, end.err = convmodel.OutcomeFailed, terr
		}
		tr.end = end
	} else if n.at < tr.t.StartedAt { // started_at only moves back
		tr.t.StartedAt = n.at
		n.add(e.TurnID, "", off)
	}
	n.touch(i, off)
}

// itemRow puts an item in its turn. An id seen before replaces that item where
// it is, whatever turn the row names.
func (n *Normalizer) itemRow(off int64, e *rawEvent, r rawItem) {
	i, seen := n.turnAt[e.TurnID]
	if e.TurnID == "" {
		i, seen = len(n.turns)-1, len(n.turns) > 0
	}
	loc, known := n.itemAt[r.ID]
	if known {
		i, seen = loc.turn, true
	}
	it, ok := n.item(r, e, off)
	if ok {
		switch {
		case seen:
		case e.TurnID == "":
			n.skip("item:no_turn")
			return
		default:
			i, seen = n.openTurn(e.TurnID, off), true
		}
		n.upsert(i, it, off)
	}
	if seen {
		n.touch(i, off)
	}
}

func (n *Normalizer) openTurn(id string, off int64) int {
	i := len(n.turns)
	n.turns = append(n.turns, &turnRec{lastAt: n.at, t: convmodel.Turn{
		ID: id, Index: i, StartedAt: n.at, Outcome: convmodel.OutcomeRunning, Items: []convmodel.Item{}, Offset: off,
	}})
	n.turnAt[id] = i
	n.add(id, "", off)
	if i > 0 {
		n.settle(i-1, off) // no longer the last
	}
	n.settle(i, off)
	return i
}

// upsert is the only write path for items. A new id is appended to turn i.
func (n *Normalizer) upsert(i int, it convmodel.Item, off int64) {
	id := it.ID()
	loc, ok := n.itemAt[id]
	if ok {
		old := &n.turns[loc.turn].t.Items[loc.item]
		it.Offset = old.Offset
		*old = it
		i = loc.turn
	} else {
		it.Offset = off
		n.itemAt[id] = itemLoc{i, len(n.turns[i].t.Items)}
		n.turns[i].t.Items = append(n.turns[i].t.Items, it)
	}
	n.add(n.turns[i].t.ID, id, off)
}

// touch records that the current row belongs to turn i.
func (n *Normalizer) touch(i int, off int64) {
	n.turns[i].lastAt = n.at
	n.settle(i, off)
}

// settle is the one place a turn's outcome, ended_at, error and duration are
// derived: from its end row; without one, running while it is the last turn of
// a live session, else interrupted at its last row. off is -1 for SetLive.
func (n *Normalizer) settle(i int, off int64) {
	tr := n.turns[i]
	outcome := convmodel.OutcomeRunning
	var ended, duration *int64
	var terr *convmodel.TurnError
	switch {
	case tr.end != nil:
		at := max(tr.end.at, tr.t.StartedAt)
		outcome, ended, terr, duration = tr.end.outcome, &at, tr.end.err, tr.end.duration
	case i != len(n.turns)-1 || !n.live:
		at := max(tr.lastAt, tr.t.StartedAt)
		outcome, ended = convmodel.OutcomeInterrupted, &at
	}
	if tr.t.Outcome == outcome && same(tr.t.EndedAt, ended) && same(tr.t.Error, terr) && same(tr.t.DurationMS, duration) {
		return
	}
	tr.t.Outcome, tr.t.EndedAt, tr.t.Error, tr.t.DurationMS = outcome, ended, terr, duration
	n.add(tr.t.ID, "", off)
}

func same[T comparable](a, b *T) bool { return a == b || a != nil && b != nil && *a == *b }

// add records a change, once per (turn, item) within a feed.
func (n *Normalizer) add(turnID, itemID string, off int64) {
	if c := (convmodel.Change{TurnID: turnID, ItemID: itemID, Offset: off}); !slices.Contains(n.pend, c) {
		n.pend = append(n.pend, c)
	}
}

func (n *Normalizer) flush() []convmodel.Change {
	out := n.pend
	n.pend = nil
	return out
}
