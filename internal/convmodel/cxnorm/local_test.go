package cxnorm_test

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/convmodel/cxnorm"
)

// alwaysShown are the item types that end up in the conversation whenever they
// have an id. A blank UserMessage, AgentMessage or Plan does not, and a
// SubAgentActivity may only change other steps.
var alwaysShown = []string{
	"Reasoning", "ContextCompaction", "CommandExecution", "McpToolCall", "DynamicToolCall",
	"WebSearch", "ImageView", "ImageGeneration", "FileChange", "CollabAgentToolCall",
}

// TestRollouts_Local reads the rollouts of a real Codex home, when
// PDX_CODEX_ROLLOUTS names one. They are private: it prints file numbers, reasons
// and counts only, never a path, an id, a message or an error's text.
func TestRollouts_Local(t *testing.T) {
	dir := os.Getenv("PDX_CODEX_ROLLOUTS")
	if dir == "" {
		t.Skip("PDX_CODEX_ROLLOUTS is not set")
	}
	var files []string
	if filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && filepath.Ext(path) == ".jsonl" {
			files = append(files, path)
		}
		return err
	}) != nil {
		t.Fatal("cannot list the directory")
	}
	if len(files) == 0 {
		t.Fatal("0 files: is this the host that has them?")
	}

	var mu sync.Mutex
	total := map[string]int{}
	t.Run("file", func(t *testing.T) {
		for i, path := range files {
			t.Run(strconv.Itoa(i), func(t *testing.T) {
				t.Parallel()
				defer func() {
					if p := recover(); p != nil {
						t.Errorf("panic of type %T", p)
					}
				}()
				counts := checkRollout(t, path)
				mu.Lock()
				defer mu.Unlock()
				for k, c := range counts {
					total[k] += c
				}
			})
		}
	})
	t.Logf("%d files", len(files))
	for _, k := range slices.Sorted(maps.Keys(total)) {
		t.Logf("%7d %s", total[k], k)
	}
}

func checkRollout(t *testing.T, path string) map[string]int {
	b, err := os.ReadFile(path)
	if err != nil {
		t.Errorf("cannot read the file: %T", err)
		return nil
	}
	n := cxnorm.New(cxnorm.Options{SessionID: "s"})
	want := map[string]string{} // item id → type, read without the normalizer
	var start int64
	paginated := false
	var off int64
	for first := true; ; first = false {
		line, rest, whole := bytes.Cut(b, []byte("\n"))
		if !whole { // the last line may still be being written
			break
		}
		b = rest
		if _, err := n.Feed(off, line); err != nil {
			t.Errorf("feed: %T", err)
			return nil
		}
		off += int64(len(line)) + 1
		var r struct {
			Type    string
			Ordinal int64
			Payload struct {
				Type  string
				Mode  string `json:"history_mode"`
				Start int64  `json:"subagent_history_start_ordinal"`
				Item  struct{ Type, ID, Kind string }
			}
		}
		_ = json.Unmarshal(line, &r) // a field of another type does not matter here
		if first {
			paginated, start = r.Type == "session_meta" && r.Payload.Mode == "paginated", r.Payload.Start
		}
		it := r.Payload.Item
		if paginated && r.Type == "event_msg" && r.Payload.Type == "item_completed" && r.Ordinal >= start &&
			it.ID != "" && (slices.Contains(alwaysShown, it.Type) || it.Kind == "web.search") {
			want[it.ID] = it.Type
		}
	}

	conv := n.Conversation()
	if conv.Validate() != nil {
		t.Error("Validate fails")
	}
	if _, err := json.Marshal(conv); err != nil {
		t.Errorf("json.Marshal: %T", err)
	}
	counts := map[string]int{"turns": len(conv.Turns), "bad json": n.Stats().BadJSON}
	got := map[string]bool{}
	for _, turn := range conv.Turns {
		counts["turn "+string(turn.Outcome)]++
		for _, it := range turn.Items {
			got[it.ID()] = true
			counts["item "+string(it.Type)]++
		}
	}
	missing := map[string]int{}
	for id, typ := range want {
		if !got[id] {
			missing[typ]++
		}
	}
	if len(missing) > 0 {
		t.Errorf("items of the file that are not shown: %v", missing)
	}
	counts["items compared"] = len(want)
	for k, c := range n.Stats().Skipped {
		counts["skipped "+k] = c
	}
	return counts
}
