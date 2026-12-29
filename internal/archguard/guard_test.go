package archguard

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite the baselines: tighten them, or generate a new rule's")

type report struct{ red, notes []string }

// runGuard judges every rule; it writes baselines only when update is set and nothing is red.
func runGuard(root string, rules []rule, update bool) report {
	var rep report
	start := time.Now()
	files, err := scan(root)
	if err != nil {
		rep.red = append(rep.red, err.Error())
		return rep
	}
	lookup, skip := mergeBaseLookup(root)
	if skip != "" {
		rep.notes = append(rep.notes, "跳過和 merge-base 的比對："+skip)
	}
	writes := map[string][]byte{}
	for _, r := range rules {
		path := baselinePath(r.name)
		fail := func(format string, args ...any) {
			rep.red = append(rep.red, fmt.Sprintf(format, args...))
		}
		counts, err := r.count(files)
		if err != nil {
			fail("%s: 計數失敗：%v", r.name, err)
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, path))
		missing := errors.Is(err, fs.ErrNotExist)
		var head []entry
		switch {
		case missing && update:
			head = generate(r, counts)
			writes[path] = formatBaseline(head)
		case missing:
			fail("%s: 沒有 %s。\n  跑 pdx test arch-guard-tighten 產生。", r.name, path)
			continue
		case err != nil:
			fail("%s: 讀不到 %s：%v", r.name, path, err)
			continue
		default:
			if head, err = parseBaseline(data); err != nil {
				fail("%s: %s %v", r.name, path, err)
				continue
			}
		}
		rep.red = append(rep.red, overCap(r, head, counts)...)

		if !missing {
			tight := tighten(r, head, counts)
			if update {
				if out := formatBaseline(tight); !bytes.Equal(out, data) {
					writes[path] = out
				}
				head = tight // what would be written is what gets compared with the merge-base
			} else {
				kept := byKey(tight)
				for _, e := range head {
					if kept[e.key] != e {
						rep.notes = append(rep.notes, fmt.Sprintf("%s: %s 可以收緊：上限 %d，實況 %d", r.name, e.key, e.cap, counts[e.key]))
					}
				}
			}
		}

		if skip != "" {
			continue
		}
		old, exists, err := lookup(r.name)
		if err != nil {
			fail("%s: 讀不到 merge-base 上的 baseline（和 origin/main 比）。\n  %v", r.name, err)
			continue
		}
		if !exists {
			continue
		}
		base, err := parseBaseline(old)
		if err != nil {
			rep.notes = append(rep.notes, fmt.Sprintf("%s: merge-base 上的 %s 有錯（%v），只比讀得懂的行", r.name, path, err))
		}
		red, notes := loosened(r, base, head, counts)
		rep.red = append(rep.red, red...)
		rep.notes = append(rep.notes, notes...)
	}
	if update && len(rep.red) == 0 {
		for path, data := range writes {
			full := filepath.Join(root, path)
			err := os.MkdirAll(filepath.Dir(full), 0o755)
			if err == nil {
				err = os.WriteFile(full, data, 0o644)
			}
			if err != nil {
				rep.red = append(rep.red, "寫不進 baseline："+err.Error())
			}
		}
	}
	rep.notes = append(rep.notes, fmt.Sprintf("掃描 %d 個檔，%.1f 秒", len(files), time.Since(start).Seconds()))
	return rep
}

// TestArchGuard is the guard itself, run on this repository.
func TestArchGuard(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	rep := runGuard(root, rules, *update)
	// One subtest per message: pdx test shows only the first three lines of a failed test.
	for i, msg := range rep.red {
		t.Run(strconv.Itoa(i+1), func(t *testing.T) { t.Error(msg) })
	}
	for _, note := range rep.notes {
		t.Log(note)
	}
}
