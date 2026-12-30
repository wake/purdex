package cxnorm_test

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// Ids go into the output and into map keys as they are, so a row with one over
// 256 bytes is left out as a whole.
func TestLongIDs(t *testing.T) {
	ok, long := strings.Repeat("i", 256), strings.Repeat("i", 257)
	collab := func(agent string) string {
		return done(fmt.Sprintf(`{"type":"CollabAgentToolCall","id":"c","tool":"wait","receiver_thread_ids":[%q]}`, agent), "")
	}
	cases := []struct {
		name, line, ids, states string
		skipped                 string
	}{
		{"turn at the limit", start(2, ok), "a: " + ok + ":", "", ""},
		{"turn", start(2, long), "a:", "", "turn_id:oversize"},
		{"turn end", complete(2, long, ""), "a:", "", "turn_id:oversize"},
		{"turn of an item", msg(2, long, "m", "x"), "a:", "", "turn_id:oversize"},
		{"item at the limit", msg(2, "a", ok, "x"), "a:" + ok, "", ""},
		{"item", msg(2, "a", long, "x"), "a:", "", "item_id:oversize"},
		{"item in a new turn", msg(2, "b", long, "x"), "a:", "", "item_id:oversize"},
		{"agent at the limit", act("a", "s", "started", ok), "a:s", "s=running", ""},
		{"agent", act("a", "s", "started", long), "a:", "", "agent_id:oversize"},
		{"agent of a collab call at the limit", collab(ok), "a:c", "c=", ""},
		{"agent of a collab call", collab(long), "a:c", "", ""}, // the call stays, without the link
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFeeder(t, meta(), start(1, "a"), c.line)
			want := map[string]int{}
			if c.skipped != "" {
				want[c.skipped] = 1
			}
			if got := f.n.Stats().Skipped; f.ids() != c.ids || states(f) != c.states || !reflect.DeepEqual(got, want) {
				t.Errorf("ids %q states %q skipped %v", f.ids(), states(f), got)
			}
			if c.skipped == "" {
				return
			}
			// and leaves nothing behind, its time included
			without := newFeeder(t, meta(), start(1, "a"))
			untimed := `{"type":"event_msg","payload":{"type":"task_complete","turn_id":"a"}}`
			for _, step := range []func(*feeder){
				func(f *feeder) { f.setLive(false) },
				func(f *feeder) { f.feed(untimed) },
			} {
				step(f)
				step(without)
				if got, want := end(f.turns()[0]), end(without.turns()[0]); got != want {
					t.Errorf("turn ends %s, without the row %s", got, want)
				}
			}
		})
	}
}
