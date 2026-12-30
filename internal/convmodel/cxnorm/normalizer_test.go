package cxnorm_test

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/cxnorm"
)

var _ convfeed.Normalizer = (*cxnorm.Normalizer)(nil)

// Synthetic rollout rows; sec is the row's second within a fixed minute.
const base = int64(1767225600000) // 2026-01-01T00:00:00Z

func row(sec int, typ, payload string) string {
	return fmt.Sprintf(`{"timestamp":"2026-01-01T00:00:%02d.000Z","type":%q,"payload":%s}`, sec, typ, payload)
}
func ev(sec int, payload string) string { return row(sec, "event_msg", payload) }
func meta() string                      { return row(0, "session_meta", `{"history_mode":"paginated"}`) }
func start(sec int, turn string) string {
	return ev(sec, fmt.Sprintf(`{"type":"task_started","turn_id":%q}`, turn))
}
func complete(sec int, turn, extra string) string {
	return ev(sec, fmt.Sprintf(`{"type":"task_complete","turn_id":%q%s}`, turn, extra))
}
func aborted(sec int, turn, reason string) string {
	return ev(sec, fmt.Sprintf(`{"type":"turn_aborted","turn_id":%q,"reason":%q}`, turn, reason))
}
func msg(sec int, turn, id, text string) string {
	return ev(sec, fmt.Sprintf(`{"type":"item_completed","turn_id":%q,"item":{"type":"AgentMessage","id":%q,"content":[{"type":"Text","text":%q}]}}`, turn, id, text))
}

// feeder feeds rows and checks, row by row, that whatever moved in the model
// is in the returned changes. Later tasks reuse it.
type feeder struct {
	t   *testing.T
	n   *cxnorm.Normalizer
	off int64
}

func newFeeder(t *testing.T, lines ...string) *feeder {
	f := &feeder{t: t, n: cxnorm.New(cxnorm.Options{SessionID: "s"})}
	t.Cleanup(func() {
		c := f.n.Conversation()
		if err := c.Validate(); err != nil {
			t.Error(err)
		}
	})
	f.feed(lines...)
	return f
}

// feed returns the changes of the last line.
func (f *feeder) feed(lines ...string) (changes []convmodel.Change) {
	f.t.Helper()
	for _, l := range lines {
		before, off := f.n.Conversation(), f.off
		var err error
		if changes, err = f.n.Feed(off, []byte(l)); err != nil {
			f.t.Fatal(err)
		}
		f.off += int64(len(l)) + 1
		f.check(before, changes, off)
	}
	return changes
}

func (f *feeder) setLive(live bool) []convmodel.Change {
	f.t.Helper()
	before := f.n.Conversation()
	changes := f.n.SetLive(live)
	f.check(before, changes, -1)
	return changes
}

func (f *feeder) check(before convmodel.Conversation, changes []convmodel.Change, off int64) {
	f.t.Helper()
	old := flat(before)
	for k, v := range flat(f.n.Conversation()) {
		want := convmodel.Change{TurnID: k[0], ItemID: k[1], Offset: off}
		if !reflect.DeepEqual(old[k], v) && !slices.Contains(changes, want) {
			f.t.Errorf("%+v changed but is not in %+v", want, changes)
		}
	}
}

// flat maps (turn id, item id) to the item, and (turn id, "") to the turn's own fields.
func flat(c convmodel.Conversation) map[[2]string]any {
	m := map[[2]string]any{}
	for _, t := range c.Turns {
		for _, it := range t.Items {
			m[[2]string{t.ID, it.ID()}] = it
		}
		t.Items = nil
		m[[2]string{t.ID, ""}] = t
	}
	return m
}

func (f *feeder) turns() []convmodel.Turn { return f.n.Conversation().Turns }

// ids is "turn:item,item turn:" for the whole conversation.
func (f *feeder) ids() string {
	var out []string
	for _, t := range f.turns() {
		var items []string
		for _, it := range t.Items {
			items = append(items, it.ID())
		}
		out = append(out, t.ID+":"+strings.Join(items, ","))
	}
	return strings.Join(out, " ")
}

// end describes a turn as "outcome endSecond errorKind durationMS".
func end(t convmodel.Turn) string {
	s := string(t.Outcome)
	if t.EndedAt != nil {
		s += fmt.Sprintf(" at=%d", (*t.EndedAt-base)/1000)
	}
	if t.Error != nil {
		s += " err=" + t.Error.Kind + "/" + t.Error.Message
	}
	if t.DurationMS != nil {
		s += fmt.Sprintf(" ms=%d", *t.DurationMS)
	}
	return s
}

func TestTurnOutcomes(t *testing.T) {
	cases := []struct {
		name  string
		lines []string
		dead  bool
		want  []string // one per turn
	}{
		{"done", []string{start(1, "a"), complete(2, "a", `,"duration_ms":900`)}, false, []string{"done at=2 ms=900"}},
		{"error string", []string{start(1, "a"), complete(2, "a", `,"error":{"message":"boom","codex_error_info":"other"}`)}, false, []string{"failed at=2 err=other/boom"}},
		{"error with data", []string{start(1, "a"), complete(2, "a", `,"error":{"message":"m","codex_error_info":{"http_connection_failed":{"status":500}}}`)}, false, []string{"failed at=2 err=http_connection_failed/m"}},
		{"aborted", []string{start(1, "a"), aborted(2, "a", "interrupted")}, false, []string{"interrupted at=2"}},
		{"budget", []string{start(1, "a"), aborted(2, "a", "budget_limited")}, false, []string{"failed at=2"}},
		{"open and live", []string{start(1, "a"), msg(2, "a", "m", "x")}, false, []string{"running"}},
		{"open and dead", []string{start(1, "a"), msg(3, "a", "m", "x")}, true, []string{"interrupted at=3"}},
		{"open, then next", []string{start(1, "a"), msg(3, "a", "m", "x"), start(4, "b")}, false, []string{"interrupted at=3", "running"}},
		{"open, last row is not the latest", []string{start(1, "a"), msg(9, "a", "m", "x"), start(10, "b"), msg(5, "a", "m2", "x")}, false, []string{"interrupted at=5", "running"}},
		{"late end", []string{start(1, "a"), start(2, "b"), complete(5, "a", "")}, false, []string{"done at=5", "running"}},
		{"last end wins", []string{start(1, "a"), complete(2, "a", `,"duration_ms":1`), aborted(3, "a", "interrupted")}, false, []string{"interrupted at=3"}},
		{"end before start", []string{start(9, "a"), complete(2, "a", `,"duration_ms":-1`)}, false, []string{"done at=9"}},
		{"end of unseen turn", []string{complete(2, "a", "")}, false, []string{"done at=2"}},
		{"item after end", []string{start(1, "a"), complete(2, "a", ""), msg(7, "a", "m", "x")}, false, []string{"done at=2"}},
		{"wrong types dropped, rest kept", []string{ev(1, `{"type":"task_started","turn_id":"a"}`), ev(2, `{"duration_ms":"x","error":"x","type":"task_complete","turn_id":"a"}`)}, false, []string{"done at=2"}},
		{"bad timestamp keeps the previous", []string{start(4, "a"), `{"timestamp":7,"type":"event_msg","payload":{"type":"task_complete","turn_id":"a"}}`}, false, []string{"done at=4"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFeeder(t, append([]string{meta()}, c.lines...)...)
			if c.dead {
				f.setLive(false)
			}
			var got []string
			for _, turn := range f.turns() {
				got = append(got, end(turn))
			}
			if !slices.Equal(got, c.want) {
				t.Errorf("turns = %q, want %q", got, c.want)
			}
		})
	}
}

func TestChanges(t *testing.T) {
	f := newFeeder(t, meta(), start(1, "a"))
	for name, c := range map[string]struct {
		got  []convmodel.Change
		turn string
	}{
		"a new turn interrupts the previous": {f.feed(start(2, "b")), "a"},
		"a late end reports its own turn":    {f.feed(complete(3, "a", "")), "a"},
	} {
		if !slices.ContainsFunc(c.got, func(x convmodel.Change) bool { return x.TurnID == c.turn && x.ItemID == "" }) {
			t.Errorf("%s: %+v", name, c.got)
		}
	}
	want := []convmodel.Change{{TurnID: "b", Offset: -1}}
	if got := f.setLive(false); !slices.Equal(got, want) {
		t.Errorf("SetLive(false) = %+v", got)
	}
	if got := f.setLive(false); len(got) != 0 {
		t.Errorf("SetLive(false) again = %+v", got)
	}
	if got := f.setLive(true); !slices.Equal(got, want) || end(f.turns()[1]) != "running" {
		t.Errorf("SetLive(true) = %+v, turn %s", got, end(f.turns()[1]))
	}
	f.feed(complete(4, "b", ""))
	if got := append(f.setLive(false), f.setLive(true)...); len(got) != 0 {
		t.Errorf("SetLive on an ended turn = %+v", got)
	}
}

// A row that is not read must not lend its time to a later row without one.
func TestTimeOfUnreadRows(t *testing.T) {
	for name, unread := range map[string]string{
		"inherited":     `{"ordinal":1,` + start(9, "parent")[1:],
		"response_item": row(9, "response_item", `{}`),
		"session_meta":  row(9, "session_meta", `{"history_mode":"paginated"}`),
	} {
		f := newFeeder(t, `{"type":"session_meta","payload":{"history_mode":"paginated","subagent_history_start_ordinal":3}}`,
			start(1, "a"), unread, `{"type":"event_msg","payload":{"type":"task_started","turn_id":"b"}}`)
		if got := f.turns()[1].StartedAt; got != base+1000 {
			t.Errorf("%s: started_at = %d, want %d", name, got, base+1000)
		}
	}
}

func TestItemBeforeTaskStarted(t *testing.T) {
	f := newFeeder(t, meta(), msg(5, "a", "m", "x"))
	for _, c := range []struct{ sec, want int }{{3, 3}, {8, 3}} {
		f.feed(start(c.sec, "a"))
		if got := f.turns(); len(got) != 1 || got[0].StartedAt != base+int64(c.want)*1000 {
			t.Errorf("after task_started at %d: %+v", c.sec, got)
		}
	}
}

func TestItems(t *testing.T) {
	long := strings.Repeat("é", convmodel.MaxText)
	f := newFeeder(t, meta(),
		msg(1, "", "orphan", "no turn yet"),
		start(1, "a"),
		ev(2, `{"type":"item_completed","turn_id":"a","item":{"type":"AgentMessage","id":"m1","phase":"commentary","content":[{"text":"one "},{"text":"two"}]}}`),
		msg(2, "a", "blank", " \n "),
		msg(2, "a", "", "no id"),
		ev(2, `{"type":"item_completed","turn_id":"a","item":{"type":"Novel","id":"n"}}`),
		// the same message as response_item, under another id, and the injected environment text
		row(2, "response_item", `{"type":"message","role":"assistant","id":"r1","content":[{"type":"output_text","text":"one two"}]}`),
		row(2, "response_item", `{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>"}]}`),
		start(3, "b"),
		msg(4, "", "m2", long), // no turn_id: the last turn
	)
	if got, want := f.ids(), "a:m1 b:m2"; got != want {
		t.Fatalf("ids = %q, want %q", got, want)
	}
	a, b := f.turns()[0].Items[0].AgentText, f.turns()[1].Items[0].AgentText
	if a.Markdown != "one two" || !a.Progress || a.At != base+2000 {
		t.Errorf("m1 = %+v", a)
	}
	if !b.Truncated || len(b.Markdown) > convmodel.MaxText || b.Progress {
		t.Errorf("m2: truncated=%v len=%d progress=%v", b.Truncated, len(b.Markdown), b.Progress)
	}

	// the same id under another turn_id (even an unseen one) updates the original in place
	for _, turn := range []string{"b", "zzz"} {
		f.feed(msg(5, turn, "m1", "edited by "+turn))
		if got := f.turns(); f.ids() != "a:m1 b:m2" || got[0].Items[0].AgentText.Markdown != "edited by "+turn {
			t.Errorf("resent under %s: %q", turn, f.ids())
		}
	}
	f.feed(msg(6, "c", "m3", "a turn of its own"))
	if got, want := f.ids(), "a:m1 b:m2 c:m3"; got != want {
		t.Errorf("ids = %q, want %q", got, want)
	}
	want := map[string]int{"item:no_turn": 1, "item:blank": 1, "item:no_id": 1, "item:Novel": 1, "type:response_item": 2}
	if got := f.n.Stats().Skipped; !reflect.DeepEqual(got, want) {
		t.Errorf("skipped = %v, want %v", got, want)
	}
}

func TestSkipped(t *testing.T) {
	legacy := row(0, "session_meta", `{"history_mode":"legacy"}`)
	sub := `{"ordinal":0,"type":"session_meta","payload":{"history_mode":"paginated","subagent_history_start_ordinal":3}}`
	ord := func(n int, line string) string { return fmt.Sprintf(`{"ordinal":%d,`, n) + line[1:] }
	cases := []struct {
		name    string
		lines   []string
		ids     string
		skipped map[string]int
	}{
		{"first row is not session_meta", []string{start(1, "a"), meta(), msg(2, "a", "m", "x")}, "", map[string]int{"history:unsupported": 3}},
		{"legacy", []string{legacy, start(1, "a"), meta()}, "", map[string]int{"history:unsupported": 3}},
		{"no history_mode", []string{row(0, "session_meta", `{}`), start(1, "a")}, "", map[string]int{"history:unsupported": 2}},
		{"inherited rows of a subagent file", []string{
			sub,
			ord(1, start(1, "parent")),
			ord(2, msg(1, "parent", "inherited", "x")),
			ord(2, legacy), // the parent's own session_meta
			ord(3, start(2, "own")),
			ord(4, msg(2, "own", "m", "x")),
			ord(5, legacy),
			msg(3, "own", "no-ordinal", "x"),
		}, "own:m,no-ordinal", map[string]int{"inherited": 3, "type:session_meta": 1}},
		{"a mistyped ordinal is not inherited", []string{sub, `{"ordinal":"x",` + msg(1, "a", "m", "x")[1:]}, "a:m", map[string]int{}},
		{"tasks without turn_id", []string{meta(), start(1, ""), complete(2, "", "")}, "", map[string]int{"task:no_turn_id": 2}},
		{"other events", []string{meta(), ev(1, `{"type":"thread_rolled_back"}`)}, "", map[string]int{"event:thread_rolled_back": 1}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFeeder(t, c.lines...)
			if got := f.ids(); got != c.ids {
				t.Errorf("ids = %q, want %q", got, c.ids)
			}
			if got := f.n.Stats().Skipped; !reflect.DeepEqual(got, c.skipped) {
				t.Errorf("skipped = %v, want %v", got, c.skipped)
			}
		})
	}
}

func TestSkipKeysAreBounded(t *testing.T) {
	f := newFeeder(t, meta())
	for i := range 100 {
		f.feed(row(1, fmt.Sprintf("t%d", i), `{}`))
	}
	if got := f.n.Stats().Skipped; len(got) != 65 || got["other"] != 36 {
		t.Errorf("%d reasons, other = %d", len(got), got["other"])
	}
}

func TestOffsets(t *testing.T) {
	f := newFeeder(t, meta(), start(1, "a"))
	next, model := f.n.Next(), f.n.Conversation()
	if ch, err := f.n.Feed(0, []byte(start(2, "replayed"))); err != nil || ch != nil {
		t.Errorf("replay: %v %v", ch, err)
	}
	if err := f.n.Skip(0, 5); err != nil {
		t.Errorf("replayed skip: %v", err)
	}
	if _, err := f.n.Feed(next+1, []byte(start(2, "gap"))); !errors.Is(err, convmodel.ErrGap) {
		t.Errorf("gap: %v", err)
	}
	if err := f.n.Skip(next+1, 5); !errors.Is(err, convmodel.ErrGap) {
		t.Errorf("skip gap: %v", err)
	}
	if f.n.Next() != next || !reflect.DeepEqual(f.n.Conversation(), model) || f.n.Stats().Replayed != 2 {
		t.Errorf("replay or gap moved something: next %d, %+v", f.n.Next(), f.n.Stats())
	}
	if err := f.n.Skip(next, 9<<20); err != nil || f.n.Next() != next+9<<20+1 {
		t.Errorf("skip: %v, next %d", err, f.n.Next())
	}
	f.off = f.n.Next()
	f.feed(`{`, `[1]`, ``, `null`, `{"type":"event_msg"}`, `{"type":"event_msg","payload":{"type":"item_completed","item":7}}`,
		msg(1, "a", "big", strings.Repeat("x", 8<<20)))
	if s := f.n.Stats(); s.BadJSON != 4 || s.Skipped["line:oversize"] != 2 || f.ids() != "a:" {
		t.Errorf("stats %+v, ids %q", s, f.ids())
	}
}

func TestConversation(t *testing.T) {
	lines := []string{meta(), start(1, "a"), msg(2, "a", "m", "x"), start(3, "b"), complete(4, "a", ""), msg(5, "b", "m", "y")}
	watched := newFeeder(t, lines...) // reads the conversation between rows
	quiet := cxnorm.New(cxnorm.Options{SessionID: "s"})
	off := int64(0)
	for _, l := range lines {
		if _, err := quiet.Feed(off, []byte(l)); err != nil {
			t.Fatal(err)
		}
		off += int64(len(l)) + 1
	}
	c := quiet.Conversation()
	if !reflect.DeepEqual(c, watched.n.Conversation()) {
		t.Errorf("row by row differs: %+v", c)
	}
	if c.Provider != "codex" || c.Key != (convmodel.Key{Provider: "codex", SessionID: "s"}) || c.Capabilities != nil {
		t.Errorf("head = %+v", c)
	}
	quiet.Segment(true)
	title, usage, queued := quiet.Header()
	if title != "" || usage != nil || queued != nil || quiet.Settings() != nil || quiet.HiddenQueued() != 0 || quiet.MarkInterrupted(base) != nil {
		t.Error("a member with nothing to say said something")
	}
}
