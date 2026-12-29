package archguard

import (
	"bytes"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

type entry struct {
	key    string
	cap    int
	reason string // "" when the line has none
}

// parseBaseline reads "key<TAB>cap[<TAB>reason]" lines. The error names the first bad line; the entries it could read are
// returned with it (a duplicate keeps the lower cap).
func parseBaseline(data []byte) ([]entry, error) {
	if len(data) == 0 {
		return nil, nil
	}
	var entries []entry
	var first error
	seen := map[string]int{}
	prev := ""
	for i, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		fail := func(why string) {
			if first == nil {
				first = fmt.Errorf("第 %d 行：%s", i+1, why)
			}
		}
		if strings.Contains(line, "\r") {
			fail("有 CRLF 換行，請改成 LF")
			continue
		}
		f := strings.Split(line, "\t")
		if len(f) < 2 || len(f) > 3 || f[0] == "" {
			fail("格式要是 鍵<TAB>上限[<TAB>理由]")
			continue
		}
		n, err := strconv.Atoi(f[1])
		if err != nil || n <= 0 || strconv.Itoa(n) != f[1] {
			fail("上限要是正整數")
			continue
		}
		e := entry{key: f[0], cap: n}
		if len(f) == 3 {
			e.reason = strings.TrimSpace(f[2])
		}
		if at, dup := seen[e.key]; dup {
			fail("鍵重複：" + e.key)
			if e.cap < entries[at].cap {
				entries[at] = e
			}
			continue
		}
		if e.key < prev {
			fail("沒有照鍵排序")
		}
		prev = e.key
		seen[e.key] = len(entries)
		entries = append(entries, e)
	}
	return entries, first
}

// formatBaseline sorts by key; every line ends in \n.
func formatBaseline(entries []entry) []byte {
	sorted := append([]entry(nil), entries...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].key < sorted[j].key })
	var b bytes.Buffer
	for _, e := range sorted {
		fmt.Fprintf(&b, "%s\t%d", e.key, e.cap)
		if e.reason != "" {
			b.WriteString("\t" + e.reason)
		}
		b.WriteByte('\n')
	}
	return b.Bytes()
}
