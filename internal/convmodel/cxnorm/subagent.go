package cxnorm

import (
	"encoding/json"
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

const activityTool = "sub_agent_activity"

// agentRec is what is known of one subagent.
type agentRec struct {
	state convmodel.SubagentState // "" until a started, completed or interrupted row
	seen  map[[2]string]struct{}  // id and kind of its rows; a resent one leaves state alone
	steps []string                // ids of its rows; activityStep says which are its steps now
}

type rawActivity struct {
	AgentID string `json:"agent_thread_id"`
	Path    string `json:"agent_path"`
}

// activity converts a SubAgentActivity row. A completed or interrupted one only
// restates the agent's steps, and makes its own when there is none.
func (n *Normalizer) activity(r rawItem, e *rawEvent, off int64) (convmodel.Item, bool) {
	var state convmodel.SubagentState
	switch r.Kind {
	case "started":
		state = convmodel.SubagentRunning
	case "interacted":
	case "completed":
		state = convmodel.SubagentDone
	case "interrupted":
		state = convmodel.SubagentInterrupted
	default:
		n.skipDyn("sub_agent:" + r.Kind)
		return convmodel.Item{}, false
	}
	var c rawActivity
	decode(e.Item, &c)
	if c.AgentID == "" {
		n.skip("sub_agent:no_agent")
		return convmodel.Item{}, false
	}
	if len(c.AgentID) > maxID {
		n.skip("agent_id:oversize")
		return convmodel.Item{}, false
	}
	if e.TurnID == "" && len(n.turns) == 0 {
		n.skip("item:no_turn") // before the row can change the agent
		return convmodel.Item{}, false
	}
	a := n.agents[c.AgentID]
	if a == nil {
		a = &agentRec{seen: map[[2]string]struct{}{}}
		n.agents[c.AgentID] = a
	}
	key := [2]string{r.ID, r.Kind}
	_, resent := a.seen[key]
	if !resent {
		a.seen[key] = struct{}{}
		a.steps = append(a.steps, r.ID)
		if state != "" {
			a.state = state
		}
	}
	if (r.Kind == "completed" || r.Kind == "interrupted") && (resent || n.restate(a, c.AgentID, off)) {
		return convmodel.Item{}, false
	}
	state = a.state
	if old, _ := n.activityStep(r.ID, c.AgentID); resent && old != nil {
		state = old.Step.Subagent.State
	}
	it := n.stepItem(r, e)
	it.Step.Subagent.State = state
	return it, true
}

// activityStep is the item of id and its turn, if it is still an activity step
// of the agent: another row with the same id may have replaced it.
func (n *Normalizer) activityStep(id, agent string) (*convmodel.Item, string) {
	loc, ok := n.itemAt[id]
	if !ok {
		return nil, ""
	}
	it := &n.turns[loc.turn].t.Items[loc.item]
	if s := it.Step; s == nil || s.Tool != activityTool || s.Subagent == nil || s.Subagent.AgentID != agent {
		return nil, ""
	}
	return it, n.turns[loc.turn].t.ID
}

// restate gives the agent's state to all its steps; false when it has none.
func (n *Normalizer) restate(a *agentRec, agent string, off int64) (found bool) {
	for _, id := range a.steps {
		it, turnID := n.activityStep(id, agent)
		if it == nil {
			continue
		}
		found = true
		if it.Step.Subagent.State == a.state {
			continue
		}
		// new values: the old ones may have been handed out
		s, sub := *it.Step, *it.Step.Subagent
		sub.State = a.state
		s.Subagent = &sub
		it.Step = &s
		// not add: its scan is quadratic here, and each step changes once
		n.pend = append(n.pend, convmodel.Change{TurnID: turnID, ItemID: id, Offset: off})
	}
	return found
}

func activityFields(s *convmodel.Step, kind string, item json.RawMessage) {
	var c rawActivity
	decode(item, &c)
	s.Kind, s.Tool, s.Summary = convmodel.StepTask, activityTool, c.AgentID
	s.Status, s.Denial = convmodel.StepDone, "" // the activity itself is over
	in := map[string]string{"activity": kind}
	if strings.TrimSpace(c.Path) != "" {
		s.Summary, in["agent_path"] = c.Path, c.Path
	}
	s.Input = convmodel.MarshalNoEscape(in)
	s.Subagent = &convmodel.Subagent{AgentID: c.AgentID}
}

// collabCall says nothing about the state of the agents it names.
func collabCall(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Tool      string   `json:"tool"`
		Status    string   `json:"status"`
		Prompt    string   `json:"prompt"`
		Receivers []string `json:"receiver_thread_ids"`
	}
	decode(item, &c)
	s.Kind, s.Tool, s.Summary = convmodel.StepTask, c.Tool, c.Tool
	if c.Status == "interrupted" {
		s.Status, s.Denial = convmodel.StepDenied, "interrupted"
	}
	in := map[string]any{}
	if c.Prompt != "" {
		in["prompt"] = c.Prompt
	}
	if strings.TrimSpace(c.Prompt) != "" {
		s.Summary = c.Prompt
	}
	if len(c.Receivers) > 0 {
		in["receiver_thread_ids"] = c.Receivers
	}
	if len(c.Receivers) == 1 && c.Receivers[0] != "" && len(c.Receivers[0]) <= maxID {
		s.Subagent = &convmodel.Subagent{AgentID: c.Receivers[0]}
	}
	s.Input = convmodel.MarshalNoEscape(in)
}
