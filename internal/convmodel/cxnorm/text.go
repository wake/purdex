package cxnorm

import (
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

const maxMediaType = 256

// item converts one completed item; false means it was skipped and counted.
func (n *Normalizer) item(r rawItem, e *rawEvent) (convmodel.Item, bool) {
	switch r.Type {
	case "UserMessage", "AgentMessage", "Reasoning", "Plan", "ContextCompaction":
	default:
		n.skipDyn("item:" + r.Type)
		return convmodel.Item{}, false
	}
	if r.ID == "" {
		n.skip("item:no_id")
		return convmodel.Item{}, false
	}
	switch r.Type {
	case "UserMessage":
		return n.userItem(r)
	case "Reasoning":
		text := strings.Join(r.SummaryText, "\n\n")
		if strings.TrimSpace(text) == "" {
			text = ""
		}
		th := &convmodel.Thinking{ID: r.ID, At: n.at}
		th.Text, th.Truncated = convmodel.CapText(text, convmodel.MaxText)
		if from, to := e.StartedMS.p, e.EndedMS.p; from != nil && to != nil && *to > *from {
			th.DurationMS = *to - *from
		}
		return convmodel.Item{Type: convmodel.ItemThinking, Thinking: th}, true
	case "Plan":
		return n.agentText(r.ID, r.Text, false)
	case "ContextCompaction":
		return convmodel.Item{Type: convmodel.ItemSystem, System: &convmodel.System{
			ID: r.ID, At: n.at, Kind: convmodel.SystemCompacted,
		}}, true
	}
	var b strings.Builder
	for _, c := range r.Content {
		b.WriteString(c.Text)
	}
	return n.agentText(r.ID, b.String(), r.Phase == "commentary")
}

func (n *Normalizer) agentText(id, s string, progress bool) (convmodel.Item, bool) {
	if strings.TrimSpace(s) == "" {
		n.skip("item:blank")
		return convmodel.Item{}, false
	}
	text, cut := convmodel.CapText(s, convmodel.MaxText)
	return convmodel.Item{Type: convmodel.ItemAgentText, AgentText: &convmodel.AgentText{
		ID: id, At: n.at, Markdown: text, Truncated: cut, Progress: progress,
	}}, true
}

func (n *Normalizer) userItem(r rawItem) (convmodel.Item, bool) {
	var b strings.Builder
	var images []convmodel.Image
	for _, c := range r.Content {
		switch c.Type {
		case "text":
			b.WriteString(c.Text)
		case "image":
			images = append(images, imageOf(c.ImageURL))
		case "local_image":
			images = append(images, convmodel.Image{})
		}
	}
	if strings.TrimSpace(b.String()) == "" && len(images) == 0 {
		n.skip("item:blank")
		return convmodel.Item{}, false
	}
	u := &convmodel.UserMessage{ID: r.ID, At: n.at, Source: convmodel.SourceUser, Images: images}
	u.Text, u.Truncated = convmodel.CapText(b.String(), convmodel.MaxText)
	return convmodel.Item{Type: convmodel.ItemUser, User: u}, true
}

// imageOf keeps only the type and decoded size of a data URL; of any other
// reference nothing is kept.
func imageOf(url string) convmodel.Image {
	rest, ok := strings.CutPrefix(url, "data:")
	end := strings.IndexAny(rest, ";,")
	if !ok || end < 0 {
		return convmodel.Image{}
	}
	media, _ := convmodel.CapText(rest[:end], maxMediaType)
	img := convmodel.Image{MediaType: strings.Clone(media)} // not a view into the whole URL
	if head, data, found := strings.Cut(rest, ","); found && strings.HasSuffix(head, ";base64") {
		img.Bytes = int64(len(strings.TrimRight(data, "="))) * 3 / 4
	}
	return img
}
