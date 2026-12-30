package cxnorm_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

func activity(id, kind, agent string) string {
	return fmt.Sprintf(`{"type":"SubAgentActivity","id":%q,"kind":%q,"agent_thread_id":%q,"agent_path":"/root/%s"}`, id, kind, agent, agent)
}

// act is an activity row of one turn.
func act(turn, id, kind, agent string) string {
	return ev(2, fmt.Sprintf(`{"type":"item_completed","turn_id":%q,"item":%s}`, turn, activity(id, kind, agent)))
}

// states lists the subagent steps as "id=state", in conversation order.
func states(f *feeder) string {
	var out []string
	for _, turn := range f.turns() {
		for _, it := range turn.Items {
			if it.Step != nil && it.Step.Subagent != nil {
				out = append(out, it.Step.ID+"="+string(it.Step.Subagent.State))
			}
		}
	}
	return strings.Join(out, " ")
}

func TestSubagentSteps(t *testing.T) {
	const at = base + 2000
	sub := func(summary, input, agent string, state convmodel.SubagentState) convmodel.Step {
		return convmodel.Step{Kind: convmodel.StepTask, Tool: "sub_agent_activity", Summary: summary,
			Input: json.RawMessage(input), Subagent: &convmodel.Subagent{AgentID: agent, State: state}}
	}
	collab := func(summary, input string, agent string) convmodel.Step {
		s := convmodel.Step{Kind: convmodel.StepTask, Tool: "wait", Summary: summary, Input: json.RawMessage(input)}
		if agent != "" {
			s.Subagent = &convmodel.Subagent{AgentID: agent}
		}
		return s
	}
	call := func(fields string) string {
		return `{"type":"CollabAgentToolCall","id":"s","tool":"wait","sender_thread_id":"p","receiver_agents":[],"agents_states":{}` + fields + `}`
	}
	status := func(s convmodel.Step, st convmodel.StepStatus, denial string) convmodel.Step {
		s.Status, s.Denial = st, denial
		return s
	}
	cases := map[string]struct {
		item string
		want convmodel.Step
	}{
		"started":            {activity("s", "started", "t1"), sub("/root/t1", `{"activity":"started","agent_path":"/root/t1"}`, "t1", "running")},
		"interacted":         {activity("s", "interacted", "t1"), sub("/root/t1", `{"activity":"interacted","agent_path":"/root/t1"}`, "t1", "")},
		"completed alone":    {activity("s", "completed", "t1"), sub("/root/t1", `{"activity":"completed","agent_path":"/root/t1"}`, "t1", "done")},
		"interrupted alone":  {activity("s", "interrupted", "t1"), sub("/root/t1", `{"activity":"interrupted","agent_path":"/root/t1"}`, "t1", "interrupted")},
		"no path":            {`{"type":"SubAgentActivity","id":"s","kind":"started","agent_thread_id":"t1","agent_path":" "}`, sub("t1", `{"activity":"started"}`, "t1", "running")},
		"stray status":       {`{"type":"SubAgentActivity","id":"s","kind":"started","agent_thread_id":"t1","status":"declined"}`, sub("t1", `{"activity":"started"}`, "t1", "running")},
		"collab none":        {call(""), collab("wait", `{}`, "")},
		"collab one":         {call(`,"receiver_thread_ids":["t1"],"prompt":"go on","status":"completed"`), collab("go on", `{"prompt":"go on","receiver_thread_ids":["t1"]}`, "t1")},
		"collab empty one":   {call(`,"receiver_thread_ids":[""]`), collab("wait", `{"receiver_thread_ids":[""]}`, "")},
		"collab two":         {call(`,"receiver_thread_ids":["t1","t2"],"prompt":" "`), collab("wait", `{"prompt":" ","receiver_thread_ids":["t1","t2"]}`, "")},
		"collab failed":      {call(`,"status":"failed"`), status(collab("wait", `{}`, ""), convmodel.StepFailed, "")},
		"collab running":     {call(`,"status":"in_progress"`), status(collab("wait", `{}`, ""), convmodel.StepRunning, "")},
		"collab interrupted": {call(`,"status":"interrupted"`), status(collab("wait", `{}`, ""), convmodel.StepDenied, "interrupted")},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			w := c.want
			w.ID, w.At, w.StartedAt = "s", at, at
			if w.Status == "" {
				w.Status = convmodel.StepDone
			}
			if got := one(t, c.item, ""); !reflect.DeepEqual(got, &w) {
				g, _ := json.Marshal(got)
				t.Errorf("step = %s", g)
			}
		})
	}
	if got := one(t, mcp(`,"status":"interrupted"`), ""); got.Status != convmodel.StepDone || got.Denial != "" {
		t.Errorf("interrupted on another type: %q %q", got.Status, got.Denial)
	}
}

func TestSubagentStates(t *testing.T) {
	cases := []struct{ name, acts, want string }{
		{"started, completed", "1:started 2:completed", "1=done"},
		{"started, interacted, completed", "1:started 2:interacted 3:completed", "1=done 2=done"},
		{"completed, interacted", "1:completed 2:interacted", "1=done 2=done"},
		{"interrupted and on", "1:started 2:interrupted 3:interacted 4:completed", "1=done 3=done"},
		{"interacted after interrupted", "1:started 2:interrupted 3:interacted", "1=interrupted 3=interrupted"},
		{"completed, started", "1:completed 2:started", "1=done 2=running"},
		{"unknown, then completed", "1:interacted 2:completed", "1=done"},
		{"completed resent after a new start", "1:started 2:completed 3:started 2:completed 4:interacted", "1=done 3=running 4=running"},
		{"started resent after a new start", "1:started 2:completed 3:started 1:started", "1=done 3=running"},
		{"lone completed resent after a start", "1:completed 2:started 1:completed", "1=done 2=running"},
		{"interacted, then started with its id", "1:interacted 1:started 2:interacted", "1=running 2=running"},
		{"two agents", "1:started 2:started:u 3:completed 4:interacted:u 5:interrupted:u 6:interacted", "1=done 2=interrupted 4=interrupted 6=done"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFeeder(t, meta(), start(1, "a"))
			for _, a := range strings.Fields(c.acts) {
				p := append(strings.Split(a, ":"), "t")
				f.feed(act("a", p[0], p[1], p[2]))
			}
			if got := states(f); got != c.want {
				t.Errorf("states = %q, want %q", got, c.want)
			}
		})
	}
}

func TestSubagentAcrossTurns(t *testing.T) {
	f := newFeeder(t, meta(), start(1, "a"), act("a", "1", "started", "t"), start(2, "b"), act("b", "2", "interacted", "t"))
	before := f.n.Conversation()
	kept, _ := json.Marshal(before)
	off := f.off
	got := f.feed(act("b", "3", "completed", "t"))
	for _, want := range []convmodel.Change{{TurnID: "a", ItemID: "1", Offset: off}, {TurnID: "b", ItemID: "2", Offset: off}} {
		if !slices.Contains(got, want) {
			t.Errorf("%+v not in %+v", want, got)
		}
	}
	if n := len(slices.DeleteFunc(got, func(c convmodel.Change) bool { return c.ItemID == "" })); n != 2 {
		t.Errorf("%d item changes", n)
	}
	if now, _ := json.Marshal(before); states(f) != "1=done 2=done" || string(now) != string(kept) {
		t.Errorf("states %q, earlier copy now %s", states(f), now)
	}
	if got := f.feed(act("z", "4", "completed", "t")); len(got) != 0 || len(f.turns()) != 2 {
		t.Errorf("repeated completed: %+v, %d turns", got, len(f.turns()))
	}
	if s := f.n.Stats().Skipped; len(s) != 0 {
		t.Errorf("skipped %v", s)
	}
}

func TestSubagentResends(t *testing.T) {
	cases := []struct {
		name  string
		lines []string
		want  string
		ids   string
	}{
		{"resent, then completed", []string{act("a", "1", "started", "t"), act("a", "1", "started", "t"), act("a", "2", "completed", "t")}, "1=done", "a:1"},
		{"resent after completed", []string{act("a", "1", "started", "t"), act("a", "2", "completed", "t"), act("a", "1", "started", "t")}, "1=done", "a:1"},
		{"replaced, then resent", []string{act("a", "1", "started", "t"), act("a", "2", "completed", "t"), msg(2, "a", "1", "x"),
			act("a", "1", "started", "t"), act("a", "3", "interacted", "t")}, "1=done 3=done", "a:1,3"},
		{"all replaced, completed resent", []string{act("a", "1", "started", "t"), act("a", "2", "completed", "t"), act("a", "3", "started", "t"),
			msg(2, "a", "1", "x"), msg(2, "a", "3", "x"), act("a", "2", "completed", "t")}, "", "a:1,3"},
		{"replaced by another type", []string{act("a", "1", "started", "t"), msg(2, "a", "1", "x"), act("a", "2", "completed", "t")}, "2=done", "a:1,2"},
		{"replaced by another agent", []string{act("a", "1", "started", "t"), act("a", "1", "started", "u"), act("a", "2", "completed", "t")}, "1=running 2=done", "a:1,2"},
		{"replaced by a collab call", []string{act("a", "1", "started", "t"),
			done(`{"type":"CollabAgentToolCall","id":"1","tool":"wait","receiver_thread_ids":["t"]}`, ""), act("a", "2", "completed", "t")}, "1= 2=done", "a:1,2"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFeeder(t, append([]string{meta(), start(1, "a")}, c.lines...)...)
			if states(f) != c.want || f.ids() != c.ids {
				t.Errorf("states %q ids %q", states(f), f.ids())
			}
		})
	}
	// an activity that never became an item leaves the agent without a step
	f := newFeeder(t, meta(), act("", "1", "started", "t"), start(1, "a"), act("a", "2", "completed", "t"))
	if states(f) != "2=done" {
		t.Errorf("states %q", states(f))
	}
	// and says nothing about it
	for _, kind := range []string{"started", "completed", "interrupted"} {
		f := newFeeder(t, meta(), act("", "1", kind, "t"), start(1, "a"), act("a", "2", "interacted", "t"))
		if s := f.n.Stats().Skipped; states(f) != "2=" || !reflect.DeepEqual(s, map[string]int{"item:no_turn": 1}) {
			t.Errorf("%s: states %q, skipped %v", kind, states(f), s)
		}
	}
}

func TestSubagentSkips(t *testing.T) {
	f, items := only(t,
		act("a", "1", "paused", "t"),
		act("a", "2", "started", ""),
	)
	want := map[string]int{"sub_agent:paused": 1, "sub_agent:no_agent": 1}
	if got := f.n.Stats().Skipped; len(items) != 0 || !reflect.DeepEqual(got, want) {
		t.Errorf("items %+v, skipped %v", items, got)
	}
}
