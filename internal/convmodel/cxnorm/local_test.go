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
	"strings"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/cxnorm"
)

// shownAs is what an item type becomes in the conversation. A SubAgentActivity
// is not here: it may only change other steps.
var shownAs = map[string]convmodel.ItemType{
	"UserMessage": convmodel.ItemUser, "AgentMessage": convmodel.ItemAgentText, "Plan": convmodel.ItemAgentText,
	"Reasoning": convmodel.ItemThinking, "ContextCompaction": convmodel.ItemSystem,
	"CommandExecution": convmodel.ItemStep, "McpToolCall": convmodel.ItemStep, "DynamicToolCall": convmodel.ItemStep,
	"WebSearch": convmodel.ItemStep, "ImageView": convmodel.ItemStep, "ImageGeneration": convmodel.ItemStep,
	"FileChange": convmodel.ItemStep, "CollabAgentToolCall": convmodel.ItemStep,
}

// printable are the reasons that may be printed. The others count as "other":
// a reason can hold a string of the file.
var printable = []string{
	"inherited", "history:unsupported", "line:oversize", "turn_id:oversize", "item_id:oversize", "agent_id:oversize",
	"task:no_turn_id", "item:blank", "item:no_id", "item:no_turn", "sub_agent:no_agent", "file_change:path",
	"type:response_item", "type:compacted", "type:world_state", "type:token_usage_record",
	"type:inter_agent_communication_metadata", "event:thread_settings_applied", "event:thread_rolled_back",
}

// localRow is a row as this test reads it, without the normalizer.
type localRow struct {
	Type    string
	Ordinal int64
	Payload struct {
		Type   string
		TurnID string `json:"turn_id"`
		Mode   string `json:"history_mode"`
		Start  int64  `json:"subagent_history_start_ordinal"`
		Item   struct {
			Type, ID, Kind, Text string
			Content              []struct{ Type, Text string }
		}
	}
}

// shown is what the row's item must become, "" when it need not be there.
func (r *localRow) shown() convmodel.ItemType {
	it := r.Payload.Item
	if it.ID == "" || len(it.ID) > 256 || len(r.Payload.TurnID) > 256 {
		return ""
	}
	if it.Type == "Extension" && it.Kind == "web.search" {
		return convmodel.ItemStep
	}
	if it.Type == "UserMessage" || it.Type == "AgentMessage" || it.Type == "Plan" {
		text := it.Text
		for _, c := range it.Content {
			text += c.Text
			if c.Type == "image" || c.Type == "local_image" {
				text += "[image]"
			}
		}
		if strings.TrimSpace(text) == "" {
			return ""
		}
	}
	return shownAs[it.Type]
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
	if total["items compared"] == 0 {
		t.Error("no item was compared")
	}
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
	type place struct {
		turn string // of its first row
		typ  convmodel.ItemType
	}
	want, activity := map[string]place{}, map[string]bool{}
	var start, off int64
	paginated := false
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
		var r localRow
		if len(line) <= 8<<20 {
			_ = json.Unmarshal(line, &r) // a field of another type does not matter here
		}
		if first {
			paginated, start = r.Type == "session_meta" && r.Payload.Mode == "paginated", r.Payload.Start
		}
		if !paginated || r.Type != "event_msg" || r.Payload.Type != "item_completed" || r.Ordinal < start {
			continue
		}
		id := r.Payload.Item.ID
		activity[id] = activity[id] || r.Payload.Item.Type == "SubAgentActivity"
		if typ := r.shown(); typ != "" {
			p, seen := want[id]
			if !seen {
				p.turn = r.Payload.TurnID
			}
			p.typ = typ
			want[id] = p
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
	if !paginated && len(conv.Turns) > 0 {
		t.Error("a file that is not paginated has turns")
	}
	found := map[string]bool{}
	wrong := map[string]int{}
	for _, turn := range conv.Turns {
		counts["turn "+string(turn.Outcome)]++
		for _, it := range turn.Items {
			id := it.ID()
			found[id] = true
			counts["item "+string(it.Type)]++
			if p, ok := want[id]; !ok && !activity[id] {
				wrong["extra "+string(it.Type)]++
			} else if ok && !activity[id] && (p.typ != it.Type || p.turn != "" && p.turn != turn.ID) {
				wrong["misplaced "+string(it.Type)]++
			}
		}
	}
	for id, p := range want {
		if !found[id] {
			wrong["missing "+string(p.typ)]++
		}
	}
	if len(wrong) > 0 {
		t.Errorf("items that differ from the file: %v", wrong)
	}
	counts["items compared"] = len(want)
	for k, c := range n.Stats().Skipped {
		if !slices.Contains(printable, k) {
			k = "other"
		}
		counts["skipped "+k] += c
	}
	return counts
}
