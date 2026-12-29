package archguard

import (
	"fmt"
	"maps"
	"slices"
)

type rule struct {
	name   string               // also the baseline's file name
	unit   string               // "行"
	advice string               // what to do when it is red, one sentence
	limit  func(key string) int // the cap of a key the baseline does not list
	floor  int                  // tightening never goes below this
	count  func(files []sourceFile) (map[string]int, error)
}

type sourceFile struct {
	path string // slash-separated, relative to the repo root
	data []byte
}

func baselinePath(ruleName string) string {
	return "internal/archguard/baseline/" + ruleName + ".txt"
}

func byKey(entries []entry) map[string]entry {
	m := make(map[string]entry, len(entries))
	for _, e := range entries {
		m[e.key] = e
	}
	return m
}

// effective is the cap that really applies: a line below the default limit has no effect.
func effective(r rule, m map[string]entry, key string) int {
	return max(m[key].cap, r.limit(key))
}

func overCap(r rule, entries []entry, counts map[string]int) []string {
	listed := byKey(entries)
	var red []string
	for _, key := range slices.Sorted(maps.Keys(counts)) {
		n, limit := counts[key], effective(r, listed, key)
		if n <= limit {
			continue
		}
		how := "加上這一行"
		if _, ok := listed[key]; ok {
			how = "把那一行改成"
		}
		red = append(red, fmt.Sprintf("%s: %s 有 %d %s，上限 %d（多 %d %s）。\n  %s；真的要放在這裡，就在 %s %s（tab 分隔）：\n  %s\t%d\t<PR 或 issue 編號與原因>",
			r.name, key, n, r.unit, limit, n-limit, r.unit, r.advice, baselinePath(r.name), how, key, n))
	}
	return red
}

func tighten(r rule, entries []entry, counts map[string]int) []entry {
	var out []entry
	for _, e := range entries {
		n := counts[e.key]
		if n <= r.limit(e.key) {
			continue
		}
		e.cap = min(e.cap, max(n, r.floor))
		out = append(out, e)
	}
	return out
}

// generate is the baseline of a new rule.
func generate(r rule, counts map[string]int) []entry {
	var out []entry
	for _, key := range slices.Sorted(maps.Keys(counts)) {
		if n := counts[key]; n > r.limit(key) {
			out = append(out, entry{key: key, cap: max(n, r.floor)})
		}
	}
	return out
}

// loosened reports the caps of head that are higher than on base.
func loosened(r rule, base, head []entry, counts map[string]int) (red, notes []string) {
	old := byKey(base)
	now := byKey(head)
	for _, key := range slices.Sorted(maps.Keys(now)) {
		was, is, reason := effective(r, old, key), effective(r, now, key), now[key].reason
		if is <= was {
			continue
		}
		// An unchanged old reason does not count, or one exemption would last forever.
		if reason == "" || reason == old[key].reason {
			why := "沒有寫理由"
			if reason != "" {
				why = "理由和 merge-base 上的一字不差"
			}
			red = append(red, fmt.Sprintf("%s: %s 的上限從 %d 放寬到 %d（實況 %d），%s。\n  在 %s 那一行寫這次的理由，或把上限改回去（tab 分隔）：\n  %s\t%d\t<PR 或 issue 編號與原因>",
				r.name, key, was, is, counts[key], why, baselinePath(r.name), key, is))
			continue
		}
		note := fmt.Sprintf("%s: 豁免 %s：上限 %d（原本 %d），實況 %d", r.name, key, is, was, counts[key])
		if n := counts[key]; is > n {
			note += fmt.Sprintf("，高 %d", is-n)
		}
		notes = append(notes, note+"；理由："+reason)
	}
	return red, notes
}
