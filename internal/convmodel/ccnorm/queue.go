package ccnorm

import (
	"crypto/sha256"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/wake/purdex/internal/convmodel"
)

// The queue mirrors Claude Code's own prompt queue (the messages typed or sent
// while a turn runs, shown grey under the terminal). The rows are
// {"type":"queue-operation","operation":enqueue|dequeue|remove|popAll,"content":…}.
// dequeue carries no content, so the queue must hold every enqueue (system and peer entries, and the many with no
// content) or it would pair a dequeue with the wrong entry. It is not FIFO: task notifications go last. Measured with
// both kinds queued: strict FIFO wrong 1723 of 2055, notifications last wrong 33 of 5554.

const (
	maxQueueEntries = 50   // internal entries kept; the oldest is dropped past this
	maxQueuedText   = 2000 // runes of text kept and shown
)

// MaxQueueEntries is how many rows the feed's queue tracker keeps: with that many (hidden ones included) it may have lost older rows.
const MaxQueueEntries = maxQueueEntries

// MaxQueuedText is the cap (in runes) of a queued text the feed keeps: a text at the cap may have been cut.
const MaxQueuedText = maxQueuedText

type Queued = convmodel.Queued

// Queue sources.
const (
	QueuedUser   = "user"
	QueuedPeer   = "peer"
	QueuedSystem = "system"
)

// qEntry is what the queue keeps: the shown text already cut, and hashes of the full content for remove matching.
type qEntry struct {
	Queued
	full [sha256.Size]byte // whitespace-normalised full content
	body [sha256.Size]byte // a peer entry's normalised body (the wrapper attributes differ between enqueue and remove)

	bare   bool // stands for an enqueue with no content: hidden, and nothing to match
	notice bool // a task notification: dequeued after everything else
}

// queueSource: a trimmed content that opens like an XML-ish tag (`<` and a letter) is the harness's, not the person's;
// the cross-session wrapper (peerPrompt) is a peer's message.
func queueSource(content string) string {
	if _, _, ok := peerPrompt(content); ok {
		return QueuedPeer
	}
	t := strings.TrimLeftFunc(content, unicode.IsSpace)
	for _, tag := range harnessTags {
		if opensTag(t, tag) {
			return QueuedSystem
		}
	}
	return QueuedUser
}

// opensTag: t (already left-trimmed) starts with this very tag.
func opensTag(t, tag string) bool {
	rest, ok := strings.CutPrefix(t, "<"+tag)
	return ok && (rest == "" || rest[0] == '>' || rest[0] == '/' || unicode.IsSpace(rune(rest[0])))
}

// harnessTags are the tags Claude Code itself writes at the start of a queued command. user.go already reads bash-input,
// bash-stdout/stderr, local-command-stdout/caveat, command-name/message/args and task-notification (humanTags,
// isSlashCommand); system-reminder, local-command-stderr and user-prompt-submit-hook are the other harness wrappers.
var harnessTags = [...]string{"task-notification", "system-reminder", "command-name", "command-message", "command-args",
	"local-command-stdout", "local-command-stderr", "local-command-caveat", "bash-input", "bash-stdout", "bash-stderr",
	"user-prompt-submit-hook"}

func normSpace(s string) string { return strings.Join(strings.Fields(s), " ") }

// ShownQueued is the text the header shows for a queued user message: the message cut to maxQueuedText runes. A caller that
// looks for its own message in the header's queue compares against this.
func ShownQueued(text string) string {
	if utf8.RuneCountInString(text) > maxQueuedText {
		return string([]rune(text)[:maxQueuedText])
	}
	return text
}

func newQEntry(text string, at int64) qEntry {
	e := qEntry{Queued: Queued{At: at, Source: queueSource(text)}, full: sha256.Sum256([]byte(normSpace(text)))}
	e.notice = opensTag(strings.TrimLeftFunc(text, unicode.IsSpace), "task-notification")
	shown := text
	if e.Source == QueuedPeer {
		b, name, _ := peerPrompt(text)
		shown, e.From = strings.TrimSpace(b), cleanName(name)
		e.body = sha256.Sum256([]byte(normSpace(b)))
	}
	if utf8.RuneCountInString(shown) > maxQueuedText {
		shown = string([]rune(shown)[:maxQueuedText])
	}
	e.Text = shown
	return e
}

// removeAt drops entry i.
func (n *Normalizer) removeAt(i int) { n.queue = append(n.queue[:i:i], n.queue[i+1:]...) }

// removeBare drops the oldest contentless entry, if there is one.
func (n *Normalizer) removeBare() bool {
	i := slices.IndexFunc(n.queue, func(q qEntry) bool { return q.bare })
	if i >= 0 {
		n.removeAt(i)
	}
	return i >= 0
}

// otherSender: both name their sender and the names differ.
func otherSender(a, b qEntry) bool { return a.From != "" && b.From != "" && a.From != b.From }

// queueRemove pairs a remove row with its enqueue: by normalised content, then (peers) by body, then (notices) the
// oldest notice: an unmatched notice remove had one queued 33 of 33 times, a peer or user one its own kind 0 of 5037. Then the oldest
// contentless entry (common, so ahead of the guess that follows), then the oldest entry of
// the same source class — Claude Code absorbs queued commands in FIFO order. Neither peer step takes another sender's message. Measured on the 60 largest local
// transcripts: 1413 of 1428 removes match exactly, 14 of the other 15 match by peer body (the wrapper is re-serialised,
// e.g. the enqueued one carries a hop-chain attribute), the last one needs the fallback.
func (n *Normalizer) queueRemove(text string) {
	want := newQEntry(text, 0)
	for i, q := range n.queue {
		if q.full == want.full {
			n.removeAt(i)
			return
		}
	}
	if want.Source == QueuedPeer {
		for i, q := range n.queue {
			if q.Source == QueuedPeer && q.body == want.body && !otherSender(q, want) {
				n.removeAt(i)
				return
			}
		}
	}
	if want.notice {
		if i := slices.IndexFunc(n.queue, func(q qEntry) bool { return q.notice }); i >= 0 {
			n.removeAt(i)
			n.skip("queue:remove-fifo")
			return
		}
	}
	if n.removeBare() {
		return
	}
	// A user remove with no match falls back only when exactly one user entry is queued: hiding a message that is still
	// queued is worse than briefly showing a delivered one.
	idx, count := -1, 0
	for i, q := range n.queue {
		if q.Source == want.Source && !otherSender(q, want) {
			count++
			if idx < 0 {
				idx = i
			}
		}
	}
	if idx >= 0 && (want.Source != QueuedUser || count == 1) {
		n.removeAt(idx)
		n.skip("queue:remove-fifo")
		return
	}
	n.skip("queue:remove-unmatched")
}

// queuePopAll is Up taking messages back into the input: one row per message of the person's, with its exact text (two
// queued gave two rows, 0-1 ms apart). All 30 local rows carried one message; with notices queued (3 times) none held
// their text. A peer message stays queued (measured on 2.1.358). A row with no content stands for one contentless entry.
// A row proves one message left, not an empty queue, so it leaves maybeMissing alone.
func (n *Normalizer) queuePopAll(l *rawLine) {
	text, ok := jsonString(l.Content)
	if !ok {
		n.removeBare()
		return
	}
	full := newQEntry(text, 0).full
	if i := slices.IndexFunc(n.queue, func(q qEntry) bool { return q.Source == QueuedUser && q.full == full }); i >= 0 {
		n.removeAt(i)
		return
	}
	n.queue = slices.DeleteFunc(n.queue, func(q qEntry) bool { return q.Source == QueuedUser })
}

func (n *Normalizer) queueRow(l *rawLine, op string) {
	switch op {
	case "enqueue", "remove":
		text, ok := jsonString(l.Content)
		if op == "remove" {
			switch {
			case ok:
				n.queueRemove(text)
			case !n.removeBare():
				n.skip("queue:content")
			}
			return
		}
		if len(n.queue) >= maxQueueEntries {
			n.queue = n.queue[1:]
			n.maybeMissing = true
			n.skip("queue:overflow")
		}
		e := qEntry{Queued: Queued{At: l.at, Source: QueuedSystem}, bare: true}
		if ok {
			e = newQEntry(text, l.at)
		}
		n.queue = append(n.queue, e)
	case "dequeue":
		if len(n.queue) == 0 {
			n.skip("queue:dequeue-empty")
			return
		}
		n.removeAt(max(slices.IndexFunc(n.queue, func(q qEntry) bool { return !q.notice }), 0)) // all notices: the oldest
	case "popAll":
		n.queuePopAll(l)
	default:
		if len(op) > 64 {
			op = strings.ToValidUTF8(op[:64], "")
		}
		n.skipDyn("queue:op:" + op)
	}
}

// queuedOut is what the header shows: user and peer entries, copied.
func (n *Normalizer) queuedOut() []Queued {
	var out []Queued
	for _, q := range n.queue {
		if q.Source != QueuedSystem {
			out = append(out, q.Queued)
		}
	}
	return out
}

// QueueCut says the queue may be missing rows: it is at its cap, or since it was last known empty it dropped a row or an
// unread line may have been an enqueue.
func (n *Normalizer) QueueCut() bool { return len(n.queue) >= maxQueueEntries || n.maybeMissing }

// hideQueue drops every row without knowing they left Claude Code's queue.
func (n *Normalizer) hideQueue() { n.queue, n.maybeMissing = nil, true }

// clearQueue is for when Claude Code's queue is empty. Nothing else lifts maybeMissing: leaning to "unsure" is on
// purpose, its readers only hold back from concluding that a message did not arrive.
func (n *Normalizer) clearQueue() { n.queue, n.maybeMissing = nil, false }

// HiddenQueued is how many harness entries the header hides (task notifications, reminders…). Recall (K-1b) refuses
// when one of them is not a task notification: only those were measured to stay queued on Up (#4672). Contentless
// entries are hidden too but not counted: Up was measured to leave one (a peer message) queued.
func (n *Normalizer) HiddenQueued() int {
	c := 0
	for _, q := range n.queue {
		if q.Source == QueuedSystem && !q.bare {
			c++
		}
	}
	return c
}

// QueuedNotices is how many of the hidden entries are task notifications.
func (n *Normalizer) QueuedNotices() int {
	c := 0
	for _, q := range n.queue {
		if q.notice {
			c++
		}
	}
	return c
}
