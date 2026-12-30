package convmodel

import (
	"slices"
)

// CloneTurn deep-copies a turn.
func CloneTurn(t Turn) Turn {
	c := t
	if t.EndedAt != nil {
		e := *t.EndedAt
		c.EndedAt = &e
	}
	if t.Error != nil {
		e := *t.Error
		c.Error = &e
	}
	if t.DurationMS != nil {
		d := *t.DurationMS
		c.DurationMS = &d
	}
	c.Items = cloneItems(t.Items)
	return c
}

func cloneItems(items []Item) []Item {
	if items == nil {
		return nil
	}
	out := make([]Item, len(items))
	for i, it := range items {
		out[i] = cloneItem(it)
	}
	return out
}

func cloneItem(it Item) Item {
	c := it
	if it.User != nil {
		u := *it.User
		if u.From != nil {
			f := *u.From
			u.From = &f
		}
		u.Images = slices.Clone(u.Images)
		c.User = &u
	}
	if it.AgentText != nil {
		a := *it.AgentText
		c.AgentText = &a
	}
	if it.Thinking != nil {
		th := *it.Thinking
		c.Thinking = &th
	}
	if it.System != nil {
		s := *it.System
		s.Detail = slices.Clone(s.Detail)
		c.System = &s
	}
	if it.Step != nil {
		c.Step = cloneStep(it.Step)
	}
	return c
}

func cloneStep(s *Step) *Step {
	c := *s
	if s.DurationMS != nil {
		d := *s.DurationMS
		c.DurationMS = &d
	}
	c.Input = slices.Clone(s.Input)
	if s.Output != nil {
		o := *s.Output
		o.Images = slices.Clone(o.Images)
		c.Output = &o
	}
	if s.Diff != nil {
		d := cloneDiff(*s.Diff)
		c.Diff = &d
	}
	c.Diffs = slices.Clone(s.Diffs)
	for i := range c.Diffs {
		c.Diffs[i] = cloneDiff(c.Diffs[i])
	}
	if s.Command != nil {
		cm := *s.Command
		if cm.ExitCode != nil {
			e := *cm.ExitCode
			cm.ExitCode = &e
		}
		c.Command = &cm
	}
	if s.Subagent != nil {
		sa := *s.Subagent
		c.Subagent = &sa
	}
	if s.Question != nil {
		q := *s.Question
		q.Questions = make([]QuestionItem, len(s.Question.Questions))
		for i, qi := range s.Question.Questions {
			qi.Options = slices.Clone(qi.Options)
			q.Questions[i] = qi
		}
		if s.Question.Answers != nil {
			q.Answers = make([][]string, len(s.Question.Answers))
			for i, a := range s.Question.Answers {
				q.Answers[i] = slices.Clone(a)
			}
		}
		c.Question = &q
	}
	if s.Read != nil {
		r := *s.Read
		c.Read = &r
	}
	if s.Search != nil {
		sc := *s.Search
		c.Search = &sc
	}
	c.Children = cloneItems(s.Children)
	return &c
}

func cloneDiff(d Diff) Diff {
	d.Hunks = slices.Clone(d.Hunks)
	for i := range d.Hunks {
		d.Hunks[i].Lines = slices.Clone(d.Hunks[i].Lines)
	}
	return d
}

// ID is the id of an item's variant ("" for an unknown type).
func (it Item) ID() string {
	switch {
	case it.User != nil:
		return it.User.ID
	case it.AgentText != nil:
		return it.AgentText.ID
	case it.Thinking != nil:
		return it.Thinking.ID
	case it.Step != nil:
		return it.Step.ID
	case it.System != nil:
		return it.System.ID
	}
	return ""
}
