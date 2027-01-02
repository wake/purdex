package convfeed

import (
	"encoding/json"

	"github.com/wake/purdex/internal/convmodel"
)

// CopyLastTurns returns the newest n turns (oldest first) as a deep copy made under the entry's lock: nothing in it is
// shared with the entry, so a caller outside the package may read and change it while the entry is refreshed. A turn
// that cannot be copied is left out (the model's own JSON always round-trips; this only guards a damaged item).
// Offsets, which never go on the wire, are not kept.
func (e *Entry) CopyLastTurns(n int) []convmodel.Turn {
	e.mu.Lock()
	defer e.mu.Unlock()
	all := e.conv().Turns
	if n < 1 || len(all) == 0 {
		return nil
	}
	start := len(all) - n
	if start < 0 {
		start = 0
	}
	out := make([]convmodel.Turn, 0, len(all)-start)
	for _, t := range all[start:] {
		b, err := json.Marshal(t)
		if err != nil {
			continue
		}
		var c convmodel.Turn
		if err := json.Unmarshal(b, &c); err != nil {
			continue
		}
		out = append(out, c)
	}
	return out
}

// CopyTurnsFrom returns the turn whose id is fromID and every turn after it (oldest first) as a deep copy made under the
// entry's lock, with found=true. An empty fromID, or one no turn has any more, returns every turn with found=false. The copy
// is made as in CopyLastTurns: nothing in it is shared with the entry, and a turn that cannot be copied is left out.
func (e *Entry) CopyTurnsFrom(fromID string) (turns []convmodel.Turn, found bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	all := e.conv().Turns
	start := 0
	if fromID != "" {
		for i, t := range all {
			if t.ID == fromID {
				start, found = i, true
				break
			}
		}
	}
	out := make([]convmodel.Turn, 0, len(all)-start)
	for _, t := range all[start:] {
		b, err := json.Marshal(t)
		if err != nil {
			continue
		}
		var c convmodel.Turn
		if err := json.Unmarshal(b, &c); err != nil {
			continue
		}
		out = append(out, c)
	}
	return out, found
}

// UserMessage is a person's message of the conversation, as far as the echo pairing looks at it.
type UserMessage struct {
	ID   string
	Text string
	At   int64 // unix ms
}

// UserItem is a user message of the conversation with the source Claude Code read it from: "user" (typed, or a send now),
// "queued" (taken from Claude Code's own queue at a tool boundary) or "slash" (a command).
type UserItem struct {
	ID, Text, Source string
	At               int64 // unix ms
}

// UserItems is every user message stamped at or after minAt (unix ms) that the person or the queue put into the conversation
// (source user, queued or slash), oldest first, read under the entry's lock. The message stages follow a sent message, or a
// sent command, through it.
func (e *Entry) UserItems(minAt int64) []UserItem {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []UserItem
	for _, t := range e.conv().Turns {
		for _, it := range t.Items {
			if it.User != nil && it.User.At >= minAt && (OwnPrompt(it.User.Source) || it.User.Source == convmodel.SourceSlash) {
				out = append(out, UserItem{ID: it.User.ID, Text: it.User.Text, Source: string(it.User.Source), At: it.User.At})
			}
		}
	}
	return out
}

// UserMessages is every source=user message of the whole conversation (oldest first), read under the entry's lock. The echo
// pairing needs the whole session, not the window or the increment being answered: a request already paired with an older
// message must not be handed to a later one with the same text.
func (e *Entry) UserMessages() []UserMessage {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []UserMessage
	for _, t := range e.conv().Turns {
		for _, it := range t.Items {
			if it.User != nil && it.User.Source == convmodel.SourceUser {
				out = append(out, UserMessage{ID: it.User.ID, Text: it.User.Text, At: it.User.At})
			}
		}
	}
	return out
}
