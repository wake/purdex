package convmodel

import "errors"

// Change reports one turn or item that a feed (or SetLive) created or changed.
type Change struct {
	TurnID, ItemID string // ItemID "" = the turn itself (opened, outcome / ended_at changed)
	Offset         int64  // byte offset of the row that caused it; -1 for a SetLive change
}

// Queued is one message waiting in Claude Code's queue.
type Queued struct {
	Text   string `json:"text"`
	At     int64  `json:"at"` // ms since the epoch, 0 when the row had no timestamp
	Source string `json:"source"`
	From   string `json:"from,omitempty"` // a peer entry's sender
}

// ErrGap is returned by Feed for a line beyond the next expected offset.
var ErrGap = errors.New("ccnorm: offset beyond the next expected line")
