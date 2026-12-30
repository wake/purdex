package cxnorm

import (
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

// item converts one completed item; false means it was skipped and counted.
func (n *Normalizer) item(r rawItem) (convmodel.Item, bool) {
	if r.Type != "AgentMessage" {
		n.skipDyn("item:" + r.Type)
		return convmodel.Item{}, false
	}
	var b strings.Builder
	for _, c := range r.Content {
		b.WriteString(c.Text)
	}
	switch {
	case r.ID == "":
		n.skip("item:no_id")
	case strings.TrimSpace(b.String()) == "":
		n.skip("item:blank")
	default:
		text, cut := convmodel.CapText(b.String(), convmodel.MaxText)
		return convmodel.Item{Type: convmodel.ItemAgentText, AgentText: &convmodel.AgentText{
			ID: r.ID, At: n.at, Markdown: text, Truncated: cut, Progress: r.Phase == "commentary",
		}}, true
	}
	return convmodel.Item{}, false
}
