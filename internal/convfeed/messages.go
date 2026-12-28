package convfeed

import "github.com/wake/purdex/internal/convmodel"

// Message is one user message or agent reply of the conversation, with where it sits: Turn is the turn's Index and Pos the
// item's position in that turn's full item list (both stable within an epoch).
type Message struct {
	Turn, Pos int
	ID        string
	At        int64 // unix ms
	Agent     bool
	Source    convmodel.Source // user messages only
	From      convmodel.From   // a copy; the zero value when the message has no sender
	Text      string
}

// OwnPrompt reports whether a user message came from the person (typed, or taken from Claude Code's queue).
func OwnPrompt(s convmodel.Source) bool {
	return s == convmodel.SourceUser || s == convmodel.SourceQueued
}

// Messages is every user message and agent reply of the conversation, oldest first, with the epoch they belong to, read
// under the entry's lock. Strings are shared, not copied.
// shortcut: each call walks the whole conversation (O(items)); start from the cursor position once a conversation holds
// a hundred thousand messages.
func (e *Entry) Messages() (epoch string, out []Message) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, t := range e.conv().Turns {
		for pos, it := range t.Items {
			switch {
			case it.User != nil:
				m := Message{Turn: t.Index, Pos: pos, ID: it.User.ID, At: it.User.At, Source: it.User.Source, Text: it.User.Text}
				if it.User.From != nil {
					m.From = *it.User.From
				}
				out = append(out, m)
			case it.AgentText != nil:
				out = append(out, Message{Turn: t.Index, Pos: pos, ID: it.AgentText.ID, At: it.AgentText.At, Agent: true, Text: it.AgentText.Markdown})
			}
		}
	}
	return e.epoch, out
}
