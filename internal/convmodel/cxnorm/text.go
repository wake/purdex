package cxnorm

import (
	"encoding/base64"
	"io"
	"mime"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

const maxMediaType = 256

// item converts one completed item; false means it was skipped and counted.
func (n *Normalizer) item(r rawItem, e *rawEvent, off int64) (convmodel.Item, bool) {
	switch r.Type {
	case "UserMessage", "AgentMessage", "Reasoning", "Plan", "ContextCompaction",
		"CommandExecution", "McpToolCall", "DynamicToolCall", "WebSearch", "ImageView", "ImageGeneration", "FileChange",
		"SubAgentActivity", "CollabAgentToolCall":
	case "Extension":
		if r.Kind != "web.search" {
			n.skipDyn("item:Extension/" + r.Kind)
			return convmodel.Item{}, false
		}
	default:
		n.skipDyn("item:" + r.Type)
		return convmodel.Item{}, false
	}
	if r.ID == "" {
		n.skip("item:no_id")
		return convmodel.Item{}, false
	}
	switch r.Type {
	case "CommandExecution", "McpToolCall", "DynamicToolCall", "WebSearch", "Extension", "ImageView", "ImageGeneration", "FileChange", "CollabAgentToolCall":
		return n.stepItem(r, e), true
	case "SubAgentActivity":
		return n.activity(r, e, off)
	case "UserMessage":
		return n.userItem(r)
	case "Reasoning":
		parts := slices.DeleteFunc(r.SummaryText, func(p string) bool { return strings.TrimSpace(p) == "" })
		th := &convmodel.Thinking{ID: r.ID, At: n.at}
		th.Text, th.Truncated = convmodel.CapText(strings.Join(parts, "\n\n"), convmodel.MaxText)
		if d, ok := span(e); ok {
			th.DurationMS = d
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

// imageOf keeps only the type and decoded size of an image data URL. Nothing is
// kept of any other reference, nor a type that is not one: it may be a path.
func imageOf(url string) convmodel.Image {
	head, data, isData := strings.Cut(url, ",")
	head, ok := strings.CutPrefix(head, "data:")
	media, params, _ := strings.Cut(head, ";")
	if !isData || !ok || len(media) > maxMediaType {
		return convmodel.Image{}
	}
	media, _, err := mime.ParseMediaType(media) // lower-cases it
	if err != nil || !strings.HasPrefix(media, "image/") {
		return convmodel.Image{}
	}
	img := convmodel.Image{MediaType: strings.Clone(media)} // not a view into the whole URL
	if params == "base64" || strings.HasSuffix(params, ";base64") {
		size, err := io.Copy(io.Discard, base64.NewDecoder(base64.StdEncoding, strings.NewReader(data)))
		if err == nil {
			img.Bytes = size
		}
	}
	return img
}
