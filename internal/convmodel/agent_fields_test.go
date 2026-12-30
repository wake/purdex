package convmodel

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// Codex P2: multi-file diffs, subagent state and conversation settings.

func TestAgentFields_OmittedWhenEmpty(t *testing.T) {
	c := &Conversation{Turns: []Turn{{ID: "t", Items: []Item{stepItem(func(s *Step) {
		s.Subagent = &Subagent{AgentID: "ag1"}
	})}}}}
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{`"diffs"`, `"omitted_diffs"`, `"state"`, `"settings"`} {
		if strings.Contains(string(b), k) {
			t.Fatalf("%s present in %s", k, b)
		}
	}
}

// fileDiffs is n one-line diffs with distinct paths.
func fileDiffs(n int) []Diff {
	ds := make([]Diff, n)
	for i := range ds {
		ds[i] = Diff{Path: fmt.Sprintf("f%d.go", i), Added: 1, Exact: true}
	}
	return ds
}

func TestAgentFields_RoundTrip(t *testing.T) {
	two := stepItem(func(s *Step) {
		s.Diffs = []Diff{{Path: "a.go", Added: 1, Exact: true}, {Path: "b.go", Removed: 2, Exact: true}}
		s.Subagent = &Subagent{AgentID: "ag1", State: SubagentInterrupted}
	})
	capped := stepItem(func(s *Step) {
		s.ID = "toolu_2"
		s.Diffs, s.OmittedDiffs = fileDiffs(MaxStepDiffs), 3
	})
	c := &Conversation{
		Settings: &Settings{Mode: "plan", Approval: "on-request", Sandbox: "read-only"},
		Turns:    []Turn{{ID: "t", Outcome: OutcomeDone, Items: []Item{two, capped}}},
	}
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"diffs":[{"path":"a.go","added":1,"removed":0,"exact":true},{"path":"b.go","added":0,"removed":2,"exact":true}]`,
		`"omitted_diffs":3`,
		`"subagent":{"agent_id":"ag1","state":"interrupted"}`,
		`"settings":{"mode":"plan","approval":"on-request","sandbox":"read-only"}`,
	} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("missing %s in %s", want, b)
		}
	}
	var back Conversation
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(&back, c) {
		t.Fatalf("round trip changed the conversation:\n got %+v\nwant %+v", back, *c)
	}
}

func TestValidate_Diffs(t *testing.T) {
	// lined gives diff i n[i] hunk lines; 0 means no hunk.
	lined := func(n ...int) []Diff {
		ds := fileDiffs(len(n))
		for i, k := range n {
			if k > 0 {
				ds[i].Hunks = []Hunk{{Lines: make([]string, k)}}
			}
		}
		return ds
	}
	truncated := func(ds []Diff) []Diff {
		ds[len(ds)-1].Truncated = true
		return ds
	}
	cases := []struct {
		name string
		mut  func(*Step)
		ok   bool
	}{
		{"two files", func(s *Step) { s.Diffs = fileDiffs(2) }, true},
		{"50 files and 3 omitted", func(s *Step) { s.Diffs, s.OmittedDiffs = fileDiffs(50), 3 }, true},
		{"400 lines in total, one truncated", func(s *Step) { s.Diffs = truncated(lined(200, 200)) }, true},
		{"400 lines, last truncated without hunks", func(s *Step) { s.Diffs = truncated(lined(400, 0)) }, true},
		{"one file", func(s *Step) { s.Diffs = fileDiffs(1) }, false},
		{"diff and diffs", func(s *Step) { s.Diff, s.Diffs = &Diff{Path: "a.go"}, fileDiffs(2) }, false},
		{"51 files", func(s *Step) { s.Diffs = fileDiffs(51) }, false},
		{"empty path", func(s *Step) { s.Diffs = fileDiffs(2); s.Diffs[1].Path = "" }, false},
		{"the same path twice", func(s *Step) { s.Diffs = fileDiffs(3); s.Diffs[2].Path = s.Diffs[0].Path }, false},
		{"401 lines in total", func(s *Step) { s.Diffs = lined(201, 200) }, false},
		{"truncated below the cap", func(s *Step) { s.Diffs = truncated(lined(199, 200)) }, false},
		{"negative omitted", func(s *Step) { s.Diffs, s.OmittedDiffs = fileDiffs(50), -1 }, false},
		{"omitted with 49 files", func(s *Step) { s.Diffs, s.OmittedDiffs = fileDiffs(49), 1 }, false},
		{"omitted without diffs", func(s *Step) { s.OmittedDiffs = 1 }, false},
	}
	for _, tc := range cases {
		c := wellFormed()
		tc.mut(step(c, "s1"))
		err := c.Validate()
		switch {
		case tc.ok && err != nil:
			t.Errorf("%s: rejected: %v", tc.name, err)
		case !tc.ok && (err == nil || !strings.Contains(err.Error(), "diffs")):
			t.Errorf("%s: error = %v, want it to mention diffs", tc.name, err)
		}
	}
}

func TestValidate_SubagentState(t *testing.T) {
	for _, st := range []SubagentState{"", SubagentRunning, SubagentDone, SubagentFailed, SubagentInterrupted} {
		c := wellFormed()
		step(c, "s1").Subagent = &Subagent{AgentID: "ag1", State: st}
		if err := c.Validate(); err != nil {
			t.Errorf("state %q rejected: %v", st, err)
		}
	}
	rejects(t, func(c *Conversation) { step(c, "s1").Subagent = &Subagent{AgentID: "ag1", State: "paused"} }, "subagent state")
}
