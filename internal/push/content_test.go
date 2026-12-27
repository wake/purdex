package push

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNormalise(t *testing.T) {
	for name, tc := range map[string]struct{ in, want string }{
		"plain":       {"hello world", "hello world"},
		"bold":        {"this is **bold** and __also__", "this is bold and also"},
		"code":        {"run `go test` now", "run go test now"},
		"fenced":      {"```\ncode\n```", "code"},
		"heading":     {"# Title\ntext", "Title text"},
		"deep head":   {"### Deep", "Deep"},
		"quote":       {"> quoted\nnext", "quoted next"},
		"bullets":     {"- a\n* b\n+ c\n1. d", "a b c d"},
		"link":        {"see [the docs](https://x.example/y?z=1) now", "see the docs now"},
		"image":       {"![alt](http://x/y.png) after", "alt after"},
		"whitespace":  {"  a \t b \n\n c  ", "a b c"},
		"empty":       {" \n ", ""},
		"cjk":         {"**完成**：已修好 `bug`", "完成：已修好 bug"},
		"stray stars": {"2 * 3 = 6", "2 * 3 = 6"},
	} {
		t.Run(name, func(t *testing.T) {
			if got := Normalise(tc.in, 240); got != tc.want {
				t.Fatalf("Normalise(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestNormalise_CutsAtARuneBoundaryWithAnEllipsis(t *testing.T) {
	in := strings.Repeat("字", 300)
	got := Normalise(in, 240)
	if utf8.RuneCountInString(got) != 241 || !strings.HasSuffix(got, "…") {
		t.Fatalf("len %d runes, tail %q", utf8.RuneCountInString(got), got[len(got)-3:])
	}
	if !utf8.ValidString(got) {
		t.Fatal("cut in the middle of a rune")
	}
	if got := Normalise(strings.Repeat("a", 240), 240); strings.HasSuffix(got, "…") {
		t.Fatal("a text exactly at the limit must not be cut")
	}
}

func approvalOpened(kind string, payload map[string]any, originTitle, originName string) Approval {
	raw, _ := json.Marshal(payload)
	return Approval{ID: "ap1", Kind: kind, Payload: raw, Origin: ApprovalOrigin{Title: originTitle, Name: originName, Ref: "_abc123"}}
}

func TestApprovalContent_ThreeKindsInBothLocales(t *testing.T) {
	lead := approvalOpened("lead", map[string]any{"reason": "need **a** team"}, "My Lead", "lead-1")
	c, ok := ApprovalContent(lead, "mlab", "zh-TW")
	if !ok || c.Title != "mlab：My Lead 申請成為 lead" || c.Body != "need a team" || c.Kind != "lead" || c.CollapseID != "ap1" {
		t.Fatalf("lead zh-TW = %+v ok %v", c, ok)
	}
	c, _ = ApprovalContent(lead, "mlab", "en")
	if c.Title != "mlab: My Lead requests to become lead" {
		t.Fatalf("lead en title = %q", c.Title)
	}

	relay := approvalOpened("self_relay", map[string]any{"used_percentage": 71.6}, "", "worker-7")
	c, ok = ApprovalContent(relay, "mlab", "zh-TW")
	if !ok || c.Title != "mlab：worker-7 申請接力（已用 72%）" || !strings.Contains(c.Body, "接力檔") || c.Kind != "self_relay" {
		t.Fatalf("self_relay zh-TW = %+v", c)
	}
	c, _ = ApprovalContent(relay, "mlab", "en")
	if c.Title != "mlab: worker-7 requests a relay (72% used)" || !strings.Contains(c.Body, "relay file") {
		t.Fatalf("self_relay en = %+v", c)
	}

	big := Content{Title: "T", Body: strings.Repeat("字", 400), Kind: "lead", ApprovalID: "ap1"}
	raw, err := big.Payload(strings.Repeat("h", 100))
	if err != nil || len(raw) > 4096 {
		t.Fatalf("a long body must be cut to fit: %d bytes, %v", len(raw), err)
	}
}

// The idle self_relay wording is gone (idle relay is retired): an old payload that still says reason=idle reads as an ordinary ask.
func TestApprovalContent_AnIdleSelfRelayPayloadReadsAsAnOrdinaryAsk(t *testing.T) {
	for _, half := range []bool{false, true} {
		idle := approvalOpened("self_relay", map[string]any{"used_percentage": 55.4, "reason": "idle", "idle_minutes": 40, "half_on_timeout": half}, "", "worker-7")
		c, ok := ApprovalContent(idle, "mlab", "zh-TW")
		if !ok || c.Title != "mlab：worker-7 申請接力（已用 55%）" || strings.Contains(c.Title+c.Body, "閒置") || strings.Contains(c.Body, "趁快取") || !strings.Contains(c.Body, "接力檔") {
			t.Fatalf("half=%v zh-TW = %+v", half, c)
		}
		c, _ = ApprovalContent(idle, "mlab", "en")
		if c.Title != "mlab: worker-7 requests a relay (55% used)" || strings.Contains(c.Title+c.Body, "idle") || !strings.Contains(c.Body, "relay file") {
			t.Fatalf("half=%v en = %+v", half, c)
		}
	}
}
