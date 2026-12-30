package cxnorm_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

// done is an item_completed row of turn a at second 2; extra is more event fields.
func done(item, extra string) string {
	return ev(2, fmt.Sprintf(`{"type":"item_completed","turn_id":"a"%s,"item":%s}`, extra, item))
}

func user(id string, content ...string) string {
	return done(fmt.Sprintf(`{"type":"UserMessage","id":%q,"content":[%s]}`, id, strings.Join(content, ",")), "")
}

func text(s string) string { return fmt.Sprintf(`{"type":"text","text":%q,"text_elements":[]}`, s) }

// only feeds one turn with the rows and returns its items, offsets cleared.
func only(t *testing.T, rows ...string) (*feeder, []convmodel.Item) {
	t.Helper()
	f := newFeeder(t, append([]string{meta(), start(1, "a")}, rows...)...)
	items := f.turns()[0].Items
	for i := range items {
		items[i].Offset = 0
	}
	return f, items
}

func TestTextItems(t *testing.T) {
	_, got := only(t,
		user("u", text("one "), `{"type":"skill","name":"s","path":"/p"}`, text("two")),
		done(`{"type":"AgentMessage","id":"m","content":[{"type":"Text","text":"hi"}]}`, ""),
		done(`{"type":"Reasoning","id":"r","summary_text":["first","second"],"raw_content":["raw"]}`, `,"started_at_ms":1000,"completed_at_ms":3500`),
		done(`{"type":"Plan","id":"p","text":"the plan"}`, ""),
		done(`{"type":"ContextCompaction","id":"c"}`, ""),
		row(2, "compacted", `{"message":"summary"}`),
	)
	const at = base + 2000
	want := []convmodel.Item{
		{Type: convmodel.ItemUser, User: &convmodel.UserMessage{ID: "u", At: at, Text: "one two", Source: convmodel.SourceUser}},
		{Type: convmodel.ItemAgentText, AgentText: &convmodel.AgentText{ID: "m", At: at, Markdown: "hi"}},
		{Type: convmodel.ItemThinking, Thinking: &convmodel.Thinking{ID: "r", At: at, Text: "first\n\nsecond", DurationMS: 2500}},
		{Type: convmodel.ItemAgentText, AgentText: &convmodel.AgentText{ID: "p", At: at, Markdown: "the plan"}},
		{Type: convmodel.ItemSystem, System: &convmodel.System{ID: "c", At: at, Kind: convmodel.SystemCompacted}},
	}
	if !reflect.DeepEqual(got, want) {
		g, _ := json.Marshal(got)
		t.Errorf("items = %s", g)
	}
}

func TestTextSkippedAndCapped(t *testing.T) {
	long := strings.Repeat("é", convmodel.MaxText)
	f, got := only(t,
		user("blank", text(" \n ")),
		user("skill", `{"type":"skill","name":"s","path":"/p"}`, `{"type":"mention","name":"m","path":"/q"}`, `{"type":"audio"}`, `{"type":"local_audio","path":"/a"}`),
		done(`{"type":"Plan","id":"p","text":"  "}`, ""),
		user("", text("x")),
		done(`{"type":"Reasoning","summary_text":["x"]}`, ""),
		done(`{"type":"Plan","text":"x"}`, ""),
		done(`{"type":"ContextCompaction"}`, ""),
		user("u", text(long)),
		done(fmt.Sprintf(`{"type":"Reasoning","id":"r","summary_text":[%q]}`, long), ""),
		done(fmt.Sprintf(`{"type":"Plan","id":"q","text":%q}`, long), ""),
		user("img", text(" "), `{"type":"local_image","path":"/p"}`),
	)
	if len(got) != 4 || f.ids() != "a:u,r,q,img" {
		t.Fatalf("ids = %q", f.ids())
	}
	u, r, p := got[0].User, got[1].Thinking, got[2].AgentText
	if !u.Truncated || len(u.Text) > convmodel.MaxText || !r.Truncated || len(r.Text) > convmodel.MaxText || !p.Truncated || len(p.Markdown) > convmodel.MaxText {
		t.Errorf("not capped: %d %d %d", len(u.Text), len(r.Text), len(p.Markdown))
	}
	if img := got[3].User; img.Text != " " || len(img.Images) != 1 {
		t.Errorf("image only = %+v", img)
	}
	if want := map[string]int{"item:blank": 3, "item:no_id": 4}; !reflect.DeepEqual(f.n.Stats().Skipped, want) {
		t.Errorf("skipped = %v", f.n.Stats().Skipped)
	}
}

func TestImages(t *testing.T) {
	url := func(u string) string { return fmt.Sprintf(`{"type":"image","image_url":%q}`, u) }
	cases := []struct {
		content, media string
		bytes          int64
	}{
		{url("data:image/png;base64,SECRETAA"), "image/png", 6},
		{url("data:image/png;base64,SECRETA="), "image/png", 5},
		{url("data:image/jpeg;base64,SECRET=="), "image/jpeg", 4},
		{url("https://SECRET.example/x.png"), "", 0},
		{`{"type":"image","file_id":"SECRETID"}`, "", 0},
		{`{"type":"local_image","path":"/SECRET/path.png"}`, "", 0},
		{url("data:image/svg+xml,SECRET"), "image/svg+xml", 0},
		{url("data:text/plain,SECRET"), "", 0}, // not an image
		{url("data:"), "", 0},
		{url("data:SECRET"), "", 0}, // no separator: not a type
		{url("data:/Users/SECRET/x.png;base64,AAAA"), "", 0},
		{url("data:https://SECRET.example/x.png,AAAA"), "", 0},
		{url("data:SECRET/dir;base64,AAAA"), "", 0},
		{url("data:IMAGE/PNG;base64,AAAA"), "image/png", 3},
		{url("data:image/png"), "", 0}, // no comma: not a data URL
		{url("data:image/SECRET/x;base64,AAAA"), "", 0},
		{url("data:image/" + strings.Repeat("t", 300) + ";base64,"), "", 0},
		// a size is given only for plain base64
		{url("data:image/png;base64,AA%3D%3D"), "image/png", 0},
		{url("data:image/png;base64,!!!!"), "image/png", 0},
	}
	var content []string
	var want []convmodel.Image
	for _, c := range cases {
		content = append(content, c.content)
		want = append(want, convmodel.Image{MediaType: c.media, Bytes: c.bytes})
	}
	f, got := only(t, user("u", content...))
	if !reflect.DeepEqual(got[0].User.Images, want) {
		t.Errorf("images = %+v", got[0].User.Images)
	}
	b, err := json.Marshal(f.n.Conversation())
	if err != nil || strings.Contains(string(b), "SECRET") || strings.Contains(string(b), "https") {
		t.Errorf("leaked: %s %v", b, err)
	}
}

func TestThinking(t *testing.T) {
	for name, c := range map[string]struct {
		summary, times, text string
		ms                   int64
	}{
		"no text":      {`[]`, `,"started_at_ms":1000,"completed_at_ms":1700`, "", 700},
		"blank text":   {`[" ","\n"]`, "", "", 0},
		"text":         {`["x"]`, "", "x", 0},
		"no start":     {`["x"]`, `,"completed_at_ms":1700`, "x", 0},
		"no end":       {`["x"]`, `,"started_at_ms":1700`, "x", 0},
		"end is zero":  {`["x"]`, `,"started_at_ms":1700,"completed_at_ms":0`, "x", 0},
		"mixed parts":  {`["x",{},null," ","y"]`, "", "x\n\ny", 0},
		"not a slice":  {`"x"`, "", "", 0},
		"string times": {`["x"]`, `,"started_at_ms":"1","completed_at_ms":"2"`, "x", 0},
	} {
		t.Run(name, func(t *testing.T) {
			_, got := only(t, done(`{"type":"Reasoning","id":"r","summary_text":`+c.summary+`}`, c.times))
			if len(got) != 1 || got[0].Thinking.Text != c.text || got[0].Thinking.DurationMS != c.ms {
				t.Errorf("got %+v", got)
			}
		})
	}
}

func TestResentItem(t *testing.T) {
	_, got := only(t,
		done(`{"type":"Plan","id":"x","text":"plan"}`, ""),
		user("y", text("after")),
		done(`{"type":"ContextCompaction","id":"x"}`, ""),
	)
	if len(got) != 2 || got[0].System == nil || got[1].User == nil {
		t.Errorf("items = %+v", got)
	}
}
