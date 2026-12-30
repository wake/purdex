package cxnorm_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/convmodel/cxnorm"
)

// randomRows is one legal rollout with every row type and item type.
func randomRows() []string {
	items := []string{
		`{"type":"UserMessage","id":"u","content":[{"type":"text","text":"hi"},{"type":"image","image_url":"data:image/png;base64,AAAA"}]}`,
		`{"type":"AgentMessage","id":"m","phase":"commentary","content":[{"type":"Text","text":"ok"}]}`,
		`{"type":"Reasoning","id":"r","summary_text":["think"]}`,
		`{"type":"Plan","id":"p","text":"plan"}`,
		`{"type":"ContextCompaction","id":"cc"}`,
		command(`,"command":["bash","-c","ls"],"cwd":"file:///tmp","status":"completed","aggregated_output":"a\n","exit_code":0,"duration":{"secs":1,"nanos":5}`),
		`{"type":"McpToolCall","id":"mc","server":"srv","tool":"do","arguments":{"n":1,"l":[2]},"result":{"content":[{"type":"text","text":"a"}]}}`,
		`{"type":"DynamicToolCall","id":"d","tool":"dyn","arguments":{"n":1},"content_items":[{"type":"inputText","text":"a"}],"error":"e"}`,
		`{"type":"WebSearch","id":"w","query":"q","action":{"queries":["q"],"url":"u","pattern":"p"}}`,
		`{"type":"Extension","id":"e","kind":"web.search","query":"q"}`,
		`{"type":"ImageView","id":"iv","path":"file:///tmp/a.png"}`,
		`{"type":"ImageGeneration","id":"ig","status":"completed","revised_prompt":"cat"}`,
		`{"type":"FileChange","id":"f","status":"completed","stderr":"e","changes":{"/a":{"type":"add","content":"x\n"},"/b":{"type":"update","unified_diff":"@@ -1 +1 @@\n-a\n+b\n","move_path":"/c"},"/d":{"type":"delete","content":"y\n"}}}`,
		activity("s1", "started", "t1"),
		activity("s2", "interacted", "t1"),
		activity("s3", "completed", "t1"),
		activity("s4", "interrupted", "t2"),
		`{"type":"CollabAgentToolCall","id":"co","tool":"wait","status":"interrupted","receiver_thread_ids":["t1"],"prompt":"x","agents_states":{}}`,
	}
	rows := []string{meta(), start(1, "a"),
		row(1, "turn_context", `{"model":"m","effort":"low","approval_policy":"never","sandbox_policy":{"type":"read-only"},"collaboration_mode":{"mode":"default"}}`)}
	for i, it := range items {
		turn := "a"
		if i > len(items)/2 {
			turn = "b"
		}
		if i == len(items)/2+1 {
			rows = append(rows, complete(3, "a", `,"duration_ms":5`), start(4, "b"))
		}
		rows = append(rows, ev(2, fmt.Sprintf(`{"type":"item_completed","turn_id":%q,"started_at_ms":1,"completed_at_ms":2,"item":%s}`, turn, it)))
	}
	return append(rows,
		ev(5, `{"type":"token_count","info":{"total_token_usage":{"output_tokens":9},"last_token_usage":{"output_tokens":9,"total_tokens":20},"model_context_window":100},"rate_limits":{"primary":{"used_percent":1.5,"window_minutes":300,"resets_at":1}}}`),
		aborted(6, "b", "interrupted"))
}

// scramble deletes, retypes and renumbers members of a decoded value.
func scramble(rng *rand.Rand, v any) any {
	if rng.IntN(25) == 0 {
		odd := []any{nil, true, "", " ", "a", "b", "t1", "s1", "u", -1, 0, 1.5, json.Number("9223372036854775807"),
			json.RawMessage("1e999"), []any{}, []any{"t1", 7}, map[string]any{}, map[string]any{"x": json.RawMessage("1e999")}}
		return odd[rng.IntN(len(odd))]
	}
	switch x := v.(type) {
	case map[string]any:
		for _, k := range slices.Sorted(maps.Keys(x)) { // sorted: a seed must replay
			if rng.IntN(30) == 0 {
				delete(x, k)
			} else {
				x[k] = scramble(rng, x[k])
			}
		}
	case []any:
		for i := range x {
			x[i] = scramble(rng, x[i])
		}
	}
	return v
}

func TestRandomRows(t *testing.T) {
	legal := randomRows()
	for seed := range uint64(400) {
		rng := rand.New(rand.NewPCG(seed, 0))
		rows := slices.Clone(legal[1:])
		if rng.IntN(2) == 0 {
			rng.Shuffle(len(rows), func(i, j int) { rows[i], rows[j] = rows[j], rows[i] })
		}
		for range rng.IntN(8) {
			i := rng.IntN(len(rows))
			if rng.IntN(2) == 0 {
				rows = slices.Delete(rows, i, i+1)
			} else {
				rows = slices.Insert(rows, rng.IntN(len(rows)), rows[i])
			}
		}
		for i, l := range rows {
			var v any
			d := json.NewDecoder(bytes.NewReader([]byte(l)))
			d.UseNumber()
			if err := d.Decode(&v); err != nil {
				t.Fatal(err)
			}
			b, err := json.Marshal(scramble(rng, v))
			if err != nil {
				t.Fatal(err)
			}
			rows[i] = string(b)
		}
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Fatalf("seed %d: panic: %v", seed, p)
				}
			}()
			n := cxnorm.New(cxnorm.Options{SessionID: "s"})
			var off int64
			// the first row stays legal, or nothing else is read
			for _, l := range append([]string{legal[0]}, rows...) {
				if _, err := n.Feed(off, []byte(l)); err != nil {
					t.Fatalf("seed %d: %v", seed, err)
				}
				off += int64(len(l)) + 1
				if rng.IntN(20) == 0 {
					n.SetLive(rng.IntN(2) == 0)
				}
			}
			c := n.Conversation()
			if err := c.Validate(); err != nil {
				t.Fatalf("seed %d: %v", seed, err)
			}
			if _, err := json.Marshal(c); err != nil {
				t.Fatalf("seed %d: %v", seed, err)
			}
		}()
	}
}
