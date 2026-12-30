package cxnorm_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

// one feeds a single completed item and returns its step.
func one(t *testing.T, item, extra string) *convmodel.Step {
	t.Helper()
	_, got := only(t, done(item, extra))
	if len(got) != 1 || got[0].Step == nil {
		t.Fatalf("not one step for %.200s: %+v", item, got)
	}
	return got[0].Step
}

func command(fields string) string {
	return `{"type":"CommandExecution","id":"s"` + fields + `}`
}

func mcp(fields string) string {
	return `{"type":"McpToolCall","id":"s","server":"srv","tool":"do"` + fields + `}`
}

func dynamic(fields string) string {
	return `{"type":"DynamicToolCall","id":"s","namespace":"ns","tool":"dyn"` + fields + `}`
}

func out(text string, lines int) *convmodel.Output {
	return &convmodel.Output{Text: text, TotalLines: lines, TotalBytes: len(text)}
}

func TestSteps(t *testing.T) {
	const at = base + 2000
	ms, code := int64(1500), 0
	search := func(summary, input string) convmodel.Step {
		return convmodel.Step{Kind: convmodel.StepSearch, Tool: "web_search", Summary: summary, Input: json.RawMessage(input), Search: &convmodel.SearchScope{Where: "web"}}
	}
	cases := map[string]struct {
		item string
		want convmodel.Step
	}{
		"command": {
			command(`,"command":["/bin/zsh","-lc","ls  -l"],"cwd":"file:///tmp/x","status":"completed","aggregated_output":"a\nb\n","exit_code":0,"duration":{"secs":1,"nanos":500000000}`),
			convmodel.Step{Kind: convmodel.StepExecute, Tool: "exec_command", Summary: "ls -l", DurationMS: &ms,
				Input: json.RawMessage(`{"command":"ls  -l","cwd":"/tmp/x"}`), Output: out("a\nb\n", 2),
				Command: &convmodel.Command{Text: "ls  -l", ExitCode: &code}},
		},
		"mcp": {
			mcp(`,"arguments":{"q":"<x>"},"result":{"content":[{"type":"text","text":"a"},{"type":"audio"},{"type":"text","text":"b"}],"isError":false}`),
			convmodel.Step{Kind: convmodel.StepOther, Tool: "mcp__srv__do", Summary: "srv · do", Input: json.RawMessage(`{"q":"<x>"}`), Output: out("a\nb", 2)},
		},
		"mcp error": {
			mcp(`,"status":"failed","error":{"message":"boom"}`),
			convmodel.Step{Kind: convmodel.StepOther, Tool: "mcp__srv__do", Status: convmodel.StepFailed, Summary: "srv · do", Input: json.RawMessage(`{}`), Output: out("boom", 1)},
		},
		"dynamic": {
			dynamic(`,"arguments":{"n":1},"content_items":[{"type":"inputText","text":"hi"},{"type":"inputAudio","data":"x"}],"error":"unused"`),
			convmodel.Step{Kind: convmodel.StepOther, Tool: "dyn", Summary: "dyn", Input: json.RawMessage(`{"n":1}`), Output: out("hi", 1)},
		},
		"dynamic error": {
			dynamic(`,"content_items":null,"error":"bad"`),
			convmodel.Step{Kind: convmodel.StepOther, Tool: "dyn", Summary: "dyn", Input: json.RawMessage(`{}`), Output: out("bad", 1)},
		},
		"web search": {
			`{"type":"WebSearch","id":"s","query":"go","action":{"type":"search","query":"other","queries":["q1","q2"]},"results":[{"t":"r"}]}`,
			search("go", `{"queries":["q1","q2"],"query":"go"}`),
		},
		"extension search": {
			`{"type":"Extension","id":"s","kind":"web.search","query":" ","action":{"type":"search","query":"act"}}`,
			search("act", `{"query":"act"}`),
		},
		"queries only": {
			`{"type":"WebSearch","id":"s","query":"","action":{"type":"search","queries":["q1","q2"]}}`,
			search("q1", `{"queries":["q1","q2"]}`),
		},
		"open page": {
			`{"type":"WebSearch","id":"s","action":{"type":"open_page","url":"https://a.test/"}}`,
			search("https://a.test/", `{"url":"https://a.test/"}`),
		},
		"find in page": {
			`{"type":"Extension","id":"s","kind":"web.search","action":{"type":"findInPage","pattern":"needle"}}`,
			search("needle", `{"pattern":"needle"}`),
		},
		"other action": {
			`{"type":"WebSearch","id":"s","action":{"type":"other"}}`,
			search("", `{}`),
		},
		"null action": {
			`{"type":"WebSearch","id":"s","query":"q","action":null}`,
			search("q", `{"query":"q"}`),
		},
		"image view": {
			`{"type":"ImageView","id":"s","path":"file:///tmp/a.png"}`,
			convmodel.Step{Kind: convmodel.StepRead, Tool: "view_image", Summary: "/tmp/a.png", Input: json.RawMessage(`{"path":"/tmp/a.png"}`)},
		},
		"image generation": {
			`{"type":"ImageGeneration","id":"s","status":"completed","revised_prompt":"a cat","result":"AAAA","saved_path":"/p"}`,
			convmodel.Step{Kind: convmodel.StepOther, Tool: "image_generation", Summary: "a cat", Input: json.RawMessage(`{"prompt":"a cat"}`)},
		},
		"image generation bare": {
			`{"type":"ImageGeneration","id":"s"}`,
			convmodel.Step{Kind: convmodel.StepOther, Tool: "image_generation", Input: json.RawMessage(`{}`)},
		},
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
}

func TestStepStatus(t *testing.T) {
	for field, want := range map[string]convmodel.StepStatus{
		`,"status":"completed"`:   convmodel.StepDone,
		`,"status":"failed"`:      convmodel.StepFailed,
		`,"status":"declined"`:    convmodel.StepDenied,
		`,"status":"in_progress"`: convmodel.StepRunning,
		`,"status":"inProgress"`:  convmodel.StepRunning,
		`,"status":"new"`:         convmodel.StepDone,
		`,"status":7`:             convmodel.StepDone,
		``:                        convmodel.StepDone,
	} {
		s := one(t, mcp(field), "")
		denial := ""
		if want == convmodel.StepDenied {
			denial = "declined"
		}
		if s.Status != want || s.Denial != denial || (s.Output == nil) != (want == convmodel.StepRunning) {
			t.Errorf("%s: %q %q output %+v", field, s.Status, s.Denial, s.Output)
		}
	}
}

func TestStepCommandShapes(t *testing.T) {
	for cmd, want := range map[string]string{
		`["/bin/zsh","-lc","ls"]`: "ls",
		`["bash","-c","ls | wc"]`: "ls | wc",
		`["/bin/sh","-c","x"]`:    "x",
		`["git","status"]`:        "git status",
		`["python","-c","x"]`:     "python -c x",
		`["bash","-x","y"]`:       "bash -x y",
		`[]`:                      "",
		`"ls"`:                    "",
	} {
		s := one(t, command(`,"command":`+cmd), "")
		text := ""
		if s.Command != nil {
			text = s.Command.Text
		}
		if text != want || s.Summary != want || (s.Command == nil) != (want == "") {
			t.Errorf("%s: %q, summary %q", cmd, text, s.Summary)
		}
	}
	for field, want := range map[string]string{
		`,"exit_code":0`: "0", `,"exit_code":-1`: "-1", ``: "null", `,"exit_code":"1"`: "null", `,"exit_code":null`: "null",
	} {
		s := one(t, command(`,"command":["ls"]`+field), "")
		if got, _ := json.Marshal(s.Command.ExitCode); string(got) != want {
			t.Errorf("%s: exit %s", field, got)
		}
	}
	bare := one(t, command(`,"command":null,"exit_code":17`), "")
	if bare.Command == nil || bare.Command.ExitCode == nil || *bare.Command.ExitCode != 17 {
		t.Errorf("exit code without a command: %+v", bare.Command)
	}
	long := one(t, command(`,"command":["`+strings.Repeat("x", convmodel.MaxInputString+1)+`"]`), "")
	if len(long.Command.Text) != convmodel.MaxInputString {
		t.Errorf("command text %d bytes", len(long.Command.Text))
	}
}

func TestStepTime(t *testing.T) {
	const times = `,"started_at_ms":1000,"completed_at_ms":3500`
	for name, c := range map[string]struct {
		duration, times, ms string
		started             int64
	}{
		"duration":       {`{"secs":2,"nanos":5000000}`, times, "2005", 1000},
		"zero duration":  {`{"secs":0,"nanos":0}`, times, "0", 1000},
		"bad nanos":      {`{"secs":0,"nanos":"x"}`, times, "2500", 1000},
		"null nanos":     {`{"secs":0,"nanos":null}`, times, "2500", 1000},
		"times only":     {`null`, times, "2500", 1000},
		"same times":     {`null`, `,"started_at_ms":9,"completed_at_ms":9`, "0", 9},
		"backwards":      {`null`, `,"started_at_ms":9,"completed_at_ms":8`, "null", 9},
		"neither":        {`null`, ``, "null", base + 2000},
		"end is zero":    {`null`, `,"started_at_ms":1000,"completed_at_ms":0`, "null", 1000},
		"start is zero":  {`null`, `,"started_at_ms":0,"completed_at_ms":5`, "null", base + 2000},
		"secs overflow":  {`{"secs":9223372036854776,"nanos":0}`, ``, "null", base + 2000},
		"overflow, span": {`{"secs":9223372036854775807,"nanos":0}`, times, "2500", 1000},
		"not an object":  {`5`, ``, "null", base + 2000},
	} {
		t.Run(name, func(t *testing.T) {
			s := one(t, command(`,"duration":`+c.duration), c.times)
			if got, _ := json.Marshal(s.DurationMS); string(got) != c.ms || s.StartedAt != c.started {
				t.Errorf("duration %s, started %d", got, s.StartedAt)
			}
		})
	}
}

func TestStepOutputCaps(t *testing.T) {
	body := "head\n" + strings.Repeat("x\n", convmodel.MaxOutput) + "tail"
	q, _ := json.Marshal(body)
	for item, keep := range map[string]convmodel.Keep{
		command(`,"aggregated_output":` + string(q)):                                convmodel.KeepTail,
		mcp(`,"result":{"content":[{"type":"text","text":` + string(q) + `}]}`):     convmodel.KeepHead,
		dynamic(`,"content_items":[{"type":"inputText","text":` + string(q) + `}]`): convmodel.KeepHead,
	} {
		o := one(t, item, "").Output
		end := strings.HasSuffix(o.Text, "tail")
		if !o.Truncated || o.Keep != keep || end != (keep == convmodel.KeepTail) || o.TotalBytes != len(body) || o.TotalLines != convmodel.MaxOutput+2 {
			t.Errorf("%.40s: keep %q truncated %v bytes %d lines %d", item, o.Keep, o.Truncated, o.TotalBytes, o.TotalLines)
		}
	}
	for _, item := range []string{command(""), mcp(""), dynamic(`,"content_items":[]`)} {
		if o := one(t, item, "").Output; !reflect.DeepEqual(o, &convmodel.Output{}) {
			t.Errorf("%s: output %+v", item, o)
		}
	}
	for item, has := range map[string]bool{
		command(`,"status":"in_progress"`):                                        false,
		command(`,"status":"in_progress","aggregated_output":"a"`):                true,
		dynamic(`,"status":"inProgress","content_items":[]`):                      false,
		dynamic(`,"status":"inProgress","content_items":[{"type":"inputImage"}]`): true,
	} {
		if o := one(t, item, "").Output; (o != nil) != has {
			t.Errorf("%s: output %+v", item, o)
		}
	}
}

func TestStepInput(t *testing.T) {
	big := strings.Repeat(`"`+strings.Repeat("v", 3000)+`",`, 8) + `"end"`
	deep := strings.Repeat(`{"a":`, convmodel.MaxInputDepth+2) + "1" + strings.Repeat("}", convmodel.MaxInputDepth+2)
	for name, c := range map[string]struct {
		args       string
		empty, cut bool
	}{
		"long string": {`{"a":"` + strings.Repeat("v", convmodel.MaxInputString+1) + `"}`, false, true},
		"long total":  {`{"a":[` + big + `]}`, false, true},
		"deep":        {deep, false, true},
		"1e999":       {`{"a":1e999}`, true, true},
		"string":      {`"s"`, true, false},
		"array":       {`[1]`, true, false},
		"null":        {`null`, true, false},
	} {
		for _, item := range []string{mcp(`,"arguments":` + c.args), dynamic(`,"arguments":` + c.args)} {
			s := one(t, item, "")
			if (string(s.Input) == "{}") != c.empty || s.InputTruncated != c.cut {
				t.Errorf("%s: truncated %v input %.60s", name, s.InputTruncated, s.Input)
			}
		}
	}
	long := strings.Repeat("v", convmodel.MaxInputString+1)
	for _, item := range []string{
		command(`,"command":["` + long + `"]`),
		`{"type":"WebSearch","id":"s","query":"` + long + `"}`,
		`{"type":"ImageView","id":"s","path":"/` + long + `"}`,
		`{"type":"ImageGeneration","id":"s","revised_prompt":"` + long + `"}`,
	} {
		if s := one(t, item, ""); !s.InputTruncated || len([]rune(s.Summary)) != convmodel.MaxSummaryRunes+1 {
			t.Errorf("%.40s: truncated %v summary %d", item, s.InputTruncated, len(s.Summary))
		}
	}
	if s := one(t, `{"type":"DynamicToolCall","id":"s","tool":"`+long+`"}`, ""); len(s.Tool) != 256 {
		t.Errorf("tool %d bytes", len(s.Tool))
	}
}

func TestStepImagesAndLeaks(t *testing.T) {
	images := func(element string) string {
		return strings.TrimSuffix(strings.Repeat(element+",", 70), ",")
	}
	f, got := only(t,
		done(`{"type":"McpToolCall","id":"m","server":"s","tool":"t","result":{"content":[`+images(`{"type":"image","data":"SECRETAA","mimeType":"image/png"}`)+`]}}`, ""),
		done(`{"type":"DynamicToolCall","id":"d","tool":"t","content_items":[{"type":"inputImage","imageUrl":"https://SECRET.example/x"},`+images(`{"type":"inputImage","imageUrl":"data:image/png;base64,SECRETAA"}`)+`]}`, ""),
		done(`{"type":"ImageGeneration","id":"g","revised_prompt":"p","result":"SECRETAA","saved_path":"/SECRET/x.png"}`, ""),
		done(`{"type":"WebSearch","id":"w","query":"q","results":[{"text":"SECRET"}]}`, ""),
		done(`{"type":"ImageView","id":"v1","path":"data:image/png;base64,SECRETAA"}`, ""),
		done(`{"type":"ImageView","id":"v2","path":"https://SECRET.example/x"}`, ""),
	)
	for i, n := range []int{70, 71} {
		o := got[i].Step.Output
		if len(o.Images) != 64 || o.Images[1] != (convmodel.Image{MediaType: "image/png", Bytes: 6}) || o.TotalLines != n || !strings.HasPrefix(o.Text, "[image]\n[image]") {
			t.Errorf("output %d: %d images, %d lines", i, len(o.Images), o.TotalLines)
		}
	}
	b, err := json.Marshal(f.n.Conversation())
	if err != nil || strings.Contains(string(b), "SECRET") {
		t.Errorf("leaked: %s %v", b, err)
	}
}

func TestStepPaths(t *testing.T) {
	for in, want := range map[string]string{
		"file:///tmp/a%20b": "/tmp/a b",
		"file://host/tmp/a": "file://host/tmp/a",
		"/tmp/a%20b":        "/tmp/a%20b",
	} {
		s := one(t, fmt.Sprintf(`{"type":"ImageView","id":"s","path":%q}`, in), "")
		c := one(t, command(fmt.Sprintf(`,"cwd":%q`, in)), "")
		if s.Summary != want || string(c.Input) != fmt.Sprintf(`{"command":"","cwd":%q}`, want) {
			t.Errorf("%s: %q %s", in, s.Summary, c.Input)
		}
	}
}

func TestStepResentAndSkipped(t *testing.T) {
	f, got := only(t,
		done(command(`,"status":"in_progress"`), ""),
		user("u", text("after")),
		done(command(`,"status":"completed"`), ""),
		done(`{"type":"Extension","id":"c","kind":"clock.sleep"}`, ""),
		done(`{"type":"Extension","kind":"image_gen.generation"}`, ""),
		done(`{"type":"Extension","kind":"web.search"}`, ""),
		done(mcp(`,"result":{"content":[{"type":"resource"}]}`), ""),
	)
	if len(got) != 2 || got[0].Step == nil || got[0].Step.Tool != "mcp__srv__do" || got[1].User == nil {
		t.Errorf("items = %+v", got)
	}
	want := map[string]int{"item:Extension/clock.sleep": 1, "item:Extension/image_gen.generation": 1, "item:no_id": 1, "tool_output:resource": 1}
	if !reflect.DeepEqual(f.n.Stats().Skipped, want) {
		t.Errorf("skipped = %v", f.n.Stats().Skipped)
	}
}

func TestSkipKeysAreShort(t *testing.T) {
	long := strings.Repeat("k", 1000)
	f, _ := only(t,
		done(dynamic(`,"content_items":[{"type":"`+long+`"}]`), ""),
		done(`{"type":"Extension","kind":"`+long+`"}`, ""),
		done(`{"type":"`+long+`"}`, ""),
		row(2, long, `{}`),
	)
	skipped := f.n.Stats().Skipped
	for k := range skipped {
		if len(k) > 256 {
			t.Errorf("reason of %d bytes", len(k))
		}
	}
	if len(skipped) != 4 {
		t.Errorf("%d reasons, want 4", len(skipped))
	}
}
