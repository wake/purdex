package ccnorm

import (
	"reflect"
	"strings"
	"testing"
)

// The queue and the transcript judge "is this a peer's message" by one rule, so one table runs both sides (#4575).

// wrapped is a synthetic peer wrapper around body; extra goes into the opening tag.
func wrapped(body, extra string) string {
	return "<cross-session-message from=\"uds:/x\" from-name=\"mlab/peer-a\"" + extra + ">\n" + body + "\n</cross-session-message>"
}

func escaped(s string) string {
	return strings.Replace(s, "<cross-session-message", `<\cross-session-message`, 1)
}

const preface = "Another Claude session sent a message:\n"

func TestPeerRule_PeerTexts(t *testing.T) {
	for name, c := range map[string]struct{ text, body string }{
		"plain":               {wrapped("hello", ""), "hello"},
		"preface":             {preface + wrapped("hello", ""), "hello"},
		"escaped":             {escaped(wrapped("hello", "")), "hello"},
		"preface and escaped": {preface + escaped(wrapped("hello", "")), "hello"},
		"full-width colon":    {"另一個對話傳來訊息：\n" + wrapped("hello", ""), "hello"},
		"leading space":       {" \n  " + wrapped("hello", ""), "hello"},
		"preface has a quote": {"about <cross-session-message>:\n" + wrapped("hello", ""), "hello"},
	} {
		q := queuedOf(norm(t, qin(1, "enqueue", c.text)))
		if want := (Queued{Text: c.body, At: ms(1), Source: "peer", From: "mlab/peer-a"}); len(q) != 1 || q[0] != want {
			t.Errorf("%s: queued = %+v, want %+v", name, q, want)
		}
		u := firstUser(t, conv(t, userRow("u1", 1, c.text)))
		if u.Source != "peer" || u.Text != c.body || u.From == nil || u.From.Name != "mlab/peer-a" {
			t.Errorf("%s: transcript = %s %q %+v", name, u.Source, u.Text, u.From)
		}
	}
}

// Only the opening tag's escape is undone: one quoted inside the body is the sender's text.
func TestPeerRule_BodyKeepsAQuotedEscape(t *testing.T) {
	quoting := "he wrote " + `<\cross-session-message from-name="z">` + " to me"
	for name, text := range map[string]string{
		"plain":   wrapped(quoting, ""),
		"preface": preface + wrapped(quoting, ""),
		"escaped": escaped(wrapped(quoting, "")),
	} {
		if q := queuedOf(norm(t, qin(1, "enqueue", text))); len(q) != 1 || q[0].Text != quoting {
			t.Errorf("%s: queued = %+v", name, q)
		}
		if u := firstUser(t, conv(t, userRow("u1", 1, text))); u.Text != quoting {
			t.Errorf("%s: transcript = %q", name, u.Text)
		}
	}
}

func TestPeerRule_UserTexts(t *testing.T) {
	for name, text := range map[string]string{
		"colon, no wrapper":    "look at this:\nhello",
		"mid sentence":         "see " + wrapped("hello", ""),
		"preface over 80":      strings.Repeat("a", 80) + ":\n" + wrapped("hello", ""),
		"two preface lines":    "first:\nsecond:\n" + wrapped("hello", ""),
		"longer name":          "<cross-session-message-example>hello",
		"longer name, escaped": `<\cross-session-message-example>hello`,
		"longer name, preface": preface + "<cross-session-messages>hello",
	} {
		q := queuedOf(norm(t, qin(1, "enqueue", text)))
		if want := (Queued{Text: text, At: ms(1), Source: "user"}); len(q) != 1 || q[0] != want {
			t.Errorf("%s: queued = %+v, want %+v", name, q, want)
		}
		u := firstUser(t, conv(t, userRow("u1", 1, text)))
		if u.Source != "user" || u.From != nil {
			t.Errorf("%s: transcript = %s %q %+v", name, u.Source, u.Text, u.From)
		}
	}
}

// A remove re-serialises the wrapper (different attributes), so the two forms must meet on the body, in both directions.
func TestPeerRule_RemoveMatchesAcrossForms(t *testing.T) {
	framed := func(body string) string { return preface + escaped(wrapped(body, ` hop-chain="abc"`)) }
	plain := func(body string) string { return wrapped(body, "") }
	for name, f := range map[string]struct{ in, out func(string) string }{
		"framed in, plain out": {framed, plain},
		"plain in, framed out": {plain, framed},
	} {
		n := norm(t, qin(1, "enqueue", "two"), qin(2, "enqueue", f.in("one")), qin(3, "enqueue", f.in("two")),
			qin(4, "remove", f.out("two")))
		if got := texts(queuedOf(n)); !reflect.DeepEqual(got, []string{"user:two", "peer:one"}) {
			t.Errorf("%s: queued = %v", name, got)
		}
		if s := n.Stats().Skipped; s["queue:remove-fifo"] != 0 || s["queue:remove-unmatched"] != 0 {
			t.Errorf("%s: skipped = %v", name, s)
		}
		feed(t, n, qop(5, "dequeue"))
		if got := texts(queuedOf(n)); !reflect.DeepEqual(got, []string{"peer:one"}) {
			t.Errorf("%s: after dequeue = %v", name, got)
		}
	}
}

// The opening tag must be whole: without its '>', closing itself, or with another tag before the '>', the text is the
// person's own and is shown as written.
func TestPeerRule_UnfinishedOpeningTagIsUser(t *testing.T) {
	for name, text := range map[string]string{
		"no '>'":                "<cross-session-message",
		"attributes, no '>'":    `<cross-session-message from="x" and then`,
		"self-closing":          "<cross-session-message/>",
		"self-closing, attrs":   `<cross-session-message from="x" />`,
		"slash after the name":  "<cross-session-message/ x>",
		"another tag first":     "<cross-session-message <b>",
		"preface, self-closing": preface + "<cross-session-message/>",
		"escaped, no '>'":       `<\cross-session-message is a tag`,
		"preface, escaped":      preface + `<\cross-session-message <b>`,
	} {
		q := queuedOf(norm(t, qin(1, "enqueue", text)))
		if want := (Queued{Text: text, At: ms(1), Source: "user"}); len(q) != 1 || q[0] != want {
			t.Errorf("%s: queued = %+v, want %+v", name, q, want)
		}
		u := firstUser(t, conv(t, userRow("u1", 1, text)))
		if u.Source != "user" || u.Text != text || u.From != nil {
			t.Errorf("%s: transcript = %s %q %+v", name, u.Source, u.Text, u.From)
		}
	}
}

// Taken for a peer's, the first row would not match its own popAll, which then drops every message of the person's.
func TestPeerRule_PopAllTakesAQuotedExampleAlone(t *testing.T) {
	example := preface + "<cross-session-message/>"
	n := norm(t, qin(1, "enqueue", example), qin(2, "enqueue", "other"), qin(3, "popAll", example))
	if got := texts(queuedOf(n)); !reflect.DeepEqual(got, []string{"user:other"}) {
		t.Fatalf("queued = %v", got)
	}
}

// A remove never takes a message that names another sender; without a name on either side the body alone decides.
func TestPeerRule_RemoveKeepsAnotherSendersMessage(t *testing.T) {
	from := func(name, extra string) string {
		if name != "" {
			extra = ` from-name="` + name + `"` + extra
		}
		return "<cross-session-message" + extra + ">\nsame\n</cross-session-message>"
	}
	in := func(name string) string { return from(name, ` hop-chain="h"`) } // so that no remove matches in full
	for name, c := range map[string]struct {
		rows []string // enqueued; "" stands for a row with no content
		rm   string
		want []string // the senders left
	}{
		"takes the sender's own":    {[]string{in("a"), in("b")}, "b", []string{"a"}},
		"only another's is queued":  {[]string{in("a")}, "b", []string{"a"}},
		"a contentless row instead": {[]string{in("a"), ""}, "b", []string{"a"}},
		"the remove names no one":   {[]string{in("a")}, "", nil},
		"the entry names no one":    {[]string{in("")}, "b", nil},
	} {
		n := norm(t)
		for i, row := range c.rows {
			if row == "" {
				feed(t, n, qop(float64(i+1), "enqueue"))
			} else {
				feed(t, n, qin(float64(i+1), "enqueue", row))
			}
		}
		feed(t, n, qin(5, "remove", from(c.rm, "")))
		var left []string
		for _, q := range queuedOf(n) {
			left = append(left, q.From)
		}
		if !reflect.DeepEqual(left, c.want) {
			t.Errorf("%s: left = %v, want %v", name, left, c.want)
		}
		// the contentless row is the one that went: a dequeue then takes the other sender's message and nothing is left over
		if name == "a contentless row instead" {
			feed(t, n, qop(6, "dequeue"), qop(7, "dequeue"))
			if got := n.Stats().Skipped["queue:dequeue-empty"]; got != 1 {
				t.Errorf("%s: dequeue-empty = %d, want 1", name, got)
			}
		}
	}
}
