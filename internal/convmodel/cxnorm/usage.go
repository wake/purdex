package cxnorm

import (
	"encoding/json"
	"math"
	"slices"

	"github.com/wake/purdex/internal/convmodel"
)

// Usage and settings are handed out by pointer and never modified after that:
// every change builds new values. Usage.cost_usd and Usage.at stay empty: a
// rollout has no cost, and at would change on every row and resend the header.

const maxSetting = 256

type rawTurnContext struct {
	Model    string          `json:"model"`
	Effort   string          `json:"effort"`
	Approval json.RawMessage `json:"approval_policy"`
	Sandbox  struct {
		Type string `json:"type"`
	} `json:"sandbox_policy"`
	Mode struct {
		Mode string `json:"mode"`
	} `json:"collaboration_mode"`
}

type rawTokenCount struct {
	Info struct {
		Total struct {
			Output whole `json:"output_tokens"`
		} `json:"total_token_usage"`
		Last struct {
			Output whole `json:"output_tokens"`
			Total  whole `json:"total_tokens"`
		} `json:"last_token_usage"`
		Window whole `json:"model_context_window"`
	} `json:"info"`
	Limits struct {
		Primary   rawWindow `json:"primary"`
		Secondary rawWindow `json:"secondary"`
	} `json:"rate_limits"`
}

type rawWindow struct {
	Used    number `json:"used_percent"`
	Minutes whole  `json:"window_minutes"`
	Resets  whole  `json:"resets_at"` // seconds
}

// number is whole for a non-negative float.
type number struct{ p *float64 }

func (f *number) UnmarshalJSON(b []byte) error {
	var v *float64
	if json.Unmarshal(b, &v) == nil && v != nil && *v >= 0 {
		f.p = v
	}
	return nil
}

// turnContext replaces the model, effort and settings with the row's snapshot.
func (n *Normalizer) turnContext(payload json.RawMessage) {
	if len(payload) == 0 || payload[0] != '{' {
		n.skip("type:turn_context")
		return
	}
	var r rawTurnContext
	decode(payload, &r)
	short := func(s string) string {
		s, _ = convmodel.CapText(s, maxSetting)
		return s
	}
	u := n.usageCopy()
	u.Model, u.Effort = short(r.Model), short(r.Effort)
	n.setUsage(u)
	n.settings = nil
	if s := (convmodel.Settings{Mode: short(r.Mode.Mode), Approval: short(enumName(r.Approval)), Sandbox: short(r.Sandbox.Type)}); s != (convmodel.Settings{}) {
		n.settings = &s
	}
}

// tokenCount takes the context and quota readings and the last turn's output.
func (n *Normalizer) tokenCount(off int64, payload json.RawMessage) {
	var r rawTokenCount
	decode(payload, &r)
	u := n.usageCopy()
	c := convmodel.Context{Tokens: r.Info.Last.Total.p, Window: r.Info.Window.p}
	if c.Window != nil && *c.Window == 0 {
		c.Window = nil
	}
	if c.Tokens != nil && c.Window != nil {
		p := 100 * float64(*c.Tokens) / float64(*c.Window)
		c.Percent = &p
	}
	if c.Tokens != nil || c.Window != nil {
		u.Context = &c
	}
	var limits []convmodel.RateLimit
	for _, w := range []rawWindow{r.Limits.Primary, r.Limits.Secondary} {
		if w.Used.p == nil {
			continue
		}
		l := convmodel.RateLimit{Kind: windowKind(w.Minutes.p), PercentUsed: *w.Used.p}
		if s := w.Resets.p; s != nil && *s <= math.MaxInt64/1000 {
			ms := *s * 1000
			l.ResetsAt = &ms
		}
		limits = append(limits, l)
	}
	if limits != nil {
		u.RateLimits = limits
	}
	n.setUsage(u)
	n.output(off, r.Info.Total.Output.p, r.Info.Last.Output.p)
}

// output adds to the last turn what the cumulative count grew by. Without two
// counts to compare, or when it fell, it adds last instead. A row with only
// last moves the baseline by it, so that the next total does not count it again.
func (n *Normalizer) output(off int64, total, last *int64) {
	i := len(n.turns) - 1
	if total == nil && last != nil && n.outTotal != nil && *last <= math.MaxInt64-*n.outTotal {
		sum := *n.outTotal + *last
		total = &sum
	}
	var add int64
	switch {
	case total != nil && n.outTotal != nil && *total >= *n.outTotal:
		add = *total - *n.outTotal
	case last != nil:
		add = *last
	}
	if total != nil {
		n.outTotal = total
	}
	if i < 0 {
		return
	}
	if t := &n.turns[i].t; add > 0 && add <= math.MaxInt64-t.OutputTokens {
		t.OutputTokens += add
		n.add(t.ID, "", off)
	}
	n.touch(i, off)
}

// windowKind follows quota.KindOf.
func windowKind(minutes *int64) string {
	if minutes != nil {
		switch m := *minutes; {
		case m >= 299 && m <= 301:
			return "5h"
		case m >= 10079 && m <= 10081:
			return "7d"
		case m >= 43199 && m <= 43201:
			return "30d"
		}
	}
	return "other"
}

func (n *Normalizer) usageCopy() convmodel.Usage {
	if n.usage == nil {
		return convmodel.Usage{}
	}
	return *n.usage
}

func (n *Normalizer) setUsage(u convmodel.Usage) {
	n.usage = nil
	if u.Model != "" || u.Effort != "" || u.Context != nil || u.RateLimits != nil {
		n.usage = &u
	}
}

// cloneUsage deep-copies a usage for Conversation.
func cloneUsage(u *convmodel.Usage) *convmodel.Usage {
	if u == nil {
		return nil
	}
	c := *u
	if u.Context != nil {
		x := *u.Context
		x.Tokens, x.Window, x.Percent = clonePtr(x.Tokens), clonePtr(x.Window), clonePtr(x.Percent)
		c.Context = &x
	}
	c.RateLimits = slices.Clone(u.RateLimits)
	for i := range c.RateLimits {
		c.RateLimits[i].ResetsAt = clonePtr(c.RateLimits[i].ResetsAt)
	}
	return &c
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}
