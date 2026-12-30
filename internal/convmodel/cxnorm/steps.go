package cxnorm

import (
	"encoding/json"
	"math"
	"net/url"
	"path"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

const (
	maxToolName     = 256
	maxOutputImages = 64 // as in ccnorm; the text and totals still count every image
)

type rawStep struct {
	Status   string `json:"status"`
	Duration *struct {
		Secs  whole `json:"secs"`
		Nanos whole `json:"nanos"`
	} `json:"duration"`
}

// stepItem converts a tool item. Each kind fills Kind, Tool, Summary, Input
// and Output; the bounds on the first three of those strings are applied here.
func (n *Normalizer) stepItem(r rawItem, e *rawEvent) convmodel.Item {
	var c rawStep
	decode(e.Item, &c)
	s := &convmodel.Step{ID: r.ID, At: n.at, Status: convmodel.StepDone, StartedAt: n.at, DurationMS: stepDuration(c, e)}
	if from := e.StartedMS.p; from != nil && *from > 0 {
		s.StartedAt = *from
	}
	switch c.Status {
	case "failed":
		s.Status = convmodel.StepFailed
	case "declined":
		s.Status, s.Denial = convmodel.StepDenied, "declined"
	case "in_progress", "inProgress":
		s.Status = convmodel.StepRunning
	}
	switch r.Type {
	case "CommandExecution":
		command(s, e.Item)
	case "FileChange":
		n.fileChange(s, e.Item)
	case "McpToolCall":
		n.mcpCall(s, e.Item)
	case "DynamicToolCall":
		n.dynamicCall(s, e.Item)
	case "WebSearch", "Extension":
		webSearch(s, e.Item)
	case "ImageView":
		imageView(s, e.Item)
	case "ImageGeneration":
		imageGeneration(s, e.Item)
	case "SubAgentActivity":
		activityFields(s, r.Kind, e.Item)
	case "CollabAgentToolCall":
		collabCall(s, e.Item)
	}
	s.Tool, _ = convmodel.CapText(s.Tool, maxToolName)
	s.Summary = convmodel.OneLine(s.Summary)
	s.Input, s.InputTruncated = stepInput(s.Input)
	return convmodel.Item{Type: convmodel.ItemStep, Step: s}
}

// span is completed_at_ms - started_at_ms, when both are there and in order.
func span(e *rawEvent) (int64, bool) {
	from, to := e.StartedMS.p, e.EndedMS.p
	if from == nil || to == nil || *to < *from {
		return 0, false
	}
	return *to - *from, true
}

func stepDuration(c rawStep, e *rawEvent) *int64 {
	if d := c.Duration; d != nil && d.Secs.p != nil && d.Nanos.p != nil {
		if frac := *d.Nanos.p / 1e6; *d.Secs.p <= (math.MaxInt64-frac)/1000 {
			ms := *d.Secs.p*1000 + frac
			return &ms
		}
	}
	// A time of 0 is no time.
	if ms, ok := span(e); ok && *e.StartedMS.p > 0 {
		return &ms
	}
	return nil
}

// stepInput is CapInput, plus the check that the result decodes as an object:
// a number such as 1e999 passes CapInput and fails Validate.
func stepInput(raw json.RawMessage) (json.RawMessage, bool) {
	in, cut := convmodel.CapInput(raw)
	var m map[string]any
	if json.Unmarshal(in, &m) != nil {
		return json.RawMessage(`{}`), true
	}
	return in, cut
}

// filePath turns a local file:// URI into its path; anything else stays.
func filePath(s string) string {
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "file" || u.Host != "" || u.Path == "" {
		return s
	}
	return u.Path
}

// setOutput leaves a running step without output until there is some.
func setOutput(s *convmodel.Step, text string, images []convmodel.Image, keep convmodel.Keep) {
	if s.Status == convmodel.StepRunning && text == "" {
		return
	}
	o := &convmodel.Output{TotalLines: convmodel.CountLines(text), TotalBytes: len(text), Images: images}
	o.Text, o.Truncated = convmodel.CapOutput(text, keep)
	if o.Truncated {
		o.Keep = keep
	}
	s.Output = o
}

func command(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Command  []string        `json:"command"`
		Cwd      string          `json:"cwd"`
		Output   string          `json:"aggregated_output"`
		ExitCode json.RawMessage `json:"exit_code"`
	}
	decode(item, &c)
	line := strings.Join(c.Command, " ")
	if len(c.Command) == 3 && slices.Contains([]string{"zsh", "bash", "sh"}, path.Base(c.Command[0])) &&
		(c.Command[1] == "-lc" || c.Command[1] == "-c") {
		line = c.Command[2]
	}
	s.Kind, s.Tool, s.Summary = convmodel.StepExecute, "exec_command", line
	in := map[string]string{"command": line}
	if c.Cwd != "" {
		in["cwd"] = filePath(c.Cwd)
	}
	s.Input = convmodel.MarshalNoEscape(in)
	// decoded on its own: a wrong type must not leave a pointer to 0
	var code *int
	if json.Unmarshal(c.ExitCode, &code) != nil {
		code = nil
	}
	if line != "" || code != nil {
		s.Command = &convmodel.Command{ExitCode: code}
		s.Command.Text, _ = convmodel.CapText(line, convmodel.MaxInputString)
	}
	setOutput(s, c.Output, nil, convmodel.KeepTail)
}

type rawContent struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	Data     string `json:"data"`     // MCP image
	MimeType string `json:"mimeType"` // MCP image
	ImageURL string `json:"imageUrl"` // dynamic tool image
}

// toolOutput joins the text blocks and `[image]` lines, as ccnorm does.
func (n *Normalizer) toolOutput(s *convmodel.Step, content []rawContent) {
	var parts []string
	var images []convmodel.Image
	for _, c := range content {
		switch c.Type {
		case "text", "inputText":
			parts = append(parts, c.Text)
		case "image", "inputImage":
			if len(images) < maxOutputImages {
				ref := c.ImageURL
				if c.Type == "image" {
					ref = "data:" + c.MimeType + ";base64," + c.Data
				}
				images = append(images, imageOf(ref))
			}
			parts = append(parts, "[image]")
		default:
			n.skipDyn("tool_output:" + c.Type)
		}
	}
	setOutput(s, strings.Join(parts, "\n"), images, convmodel.KeepHead)
}

func (n *Normalizer) mcpCall(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Server    string          `json:"server"`
		Tool      string          `json:"tool"`
		Arguments json.RawMessage `json:"arguments"`
		Result    *struct {
			Content []rawContent `json:"content"`
		} `json:"result"`
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	decode(item, &c)
	s.Kind, s.Tool, s.Summary = convmodel.StepOther, "mcp__"+c.Server+"__"+c.Tool, c.Server+" · "+c.Tool
	s.Input = c.Arguments
	if c.Result != nil {
		n.toolOutput(s, c.Result.Content)
	} else {
		setOutput(s, c.Error.Message, nil, convmodel.KeepHead)
	}
}

func (n *Normalizer) dynamicCall(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Tool      string          `json:"tool"`
		Arguments json.RawMessage `json:"arguments"`
		Content   []rawContent    `json:"content_items"`
		Error     string          `json:"error"`
	}
	decode(item, &c)
	s.Kind, s.Tool, s.Summary = convmodel.StepOther, c.Tool, c.Tool
	s.Input = c.Arguments
	if c.Content != nil {
		n.toolOutput(s, c.Content)
	} else {
		setOutput(s, c.Error, nil, convmodel.KeepHead)
	}
}

// webSearch reads a WebSearch item and its Extension form. The results are not read.
func webSearch(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Query  string `json:"query"`
		Action struct {
			Query   string   `json:"query"`
			Queries []string `json:"queries"`
			URL     string   `json:"url"`
			Pattern string   `json:"pattern"`
		} `json:"action"`
	}
	decode(item, &c)
	a := c.Action
	query := c.Query
	if strings.TrimSpace(query) == "" {
		query = a.Query
	}
	var first string
	if len(a.Queries) > 0 {
		first = a.Queries[0]
	}
	in := map[string]any{}
	for k, v := range map[string]string{"query": query, "url": a.URL, "pattern": a.Pattern} {
		if strings.TrimSpace(v) != "" {
			in[k] = v
		}
	}
	if len(a.Queries) > 0 {
		in["queries"] = a.Queries
	}
	for _, v := range []string{query, first, a.URL, a.Pattern} {
		if strings.TrimSpace(v) != "" {
			s.Summary = v
			break
		}
	}
	s.Kind, s.Tool, s.Search = convmodel.StepSearch, "web_search", &convmodel.SearchScope{Where: "web"}
	s.Input = convmodel.MarshalNoEscape(in)
}

// imageView keeps a path only: another reference may carry the image or a token.
func imageView(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Path string `json:"path"`
	}
	decode(item, &c)
	s.Kind, s.Tool = convmodel.StepRead, "view_image"
	if p := filePath(c.Path); strings.HasPrefix(p, "/") || strings.HasPrefix(p, "file:") {
		s.Summary, s.Input = p, convmodel.MarshalNoEscape(map[string]string{"path": p})
	}
}

// imageGeneration keeps the prompt only: not the image, nor where it was saved.
func imageGeneration(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Prompt string `json:"revised_prompt"`
	}
	decode(item, &c)
	s.Kind, s.Tool, s.Summary = convmodel.StepOther, "image_generation", c.Prompt
	in := map[string]string{}
	if c.Prompt != "" {
		in["prompt"] = c.Prompt
	}
	s.Input = convmodel.MarshalNoEscape(in)
}
