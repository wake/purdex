package archguard

import (
	"bytes"
	"fmt"
	"path"
	"slices"
	"strings"
)

var spaBareFetch = rule{
	name:   "spa-bare-fetch",
	unit:   "處直接呼叫 fetch",
	advice: "改用 hostFetch、pinnedHostFetch（lib/host-api.ts）或 nexFetch（lib/nex/nex-api.ts）",
	limit:  func(string) int { return 0 },
	count: func(files []sourceFile) (map[string]int, error) {
		return countSpa(files, "fetch", "", func(code []byte) (n int) {
			for _, at := range words(code, "fetch") {
				if isBareCall(bytes.TrimSpace(code[:at]), code[at+len("fetch"):]) {
					n++
				}
			}
			return n
		})
	},
}

var spaBareLocalStorage = rule{
	name:   "spa-bare-localstorage",
	unit:   "次 localStorage",
	advice: "改用 lib/storage/ 的儲存層",
	limit:  func(string) int { return 0 },
	count: func(files []sourceFile) (map[string]int, error) {
		return countSpa(files, "localStorage", "spa/src/lib/storage/", func(code []byte) int {
			return len(words(code, "localStorage"))
		})
	},
}

// countSpa counts in the code of the SPA's production files that hold word, except those under the except directory.
func countSpa(files []sourceFile, word, except string, count func(code []byte) int) (map[string]int, error) {
	counts := map[string]int{}
	for _, f := range files {
		if !strings.HasPrefix(f.path, "spa/src/") || path.Ext(f.path) == ".go" || !isProduction(f.path) ||
			except != "" && strings.HasPrefix(f.path, except) || !bytes.Contains(f.data, []byte(word)) {
			continue
		}
		code, err := codeOnly(f.data)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f.path, err)
		}
		if n := count(code); n > 0 {
			counts[f.path] = n
		}
	}
	return counts, nil
}

// words is where word stands in code as a whole identifier.
func words(code []byte, word string) (at []int) {
	for i := 0; ; i += len(word) {
		j := bytes.Index(code[i:], []byte(word))
		if j < 0 {
			return at
		}
		i += j
		if end := i + len(word); (i == 0 || !isWord(code[i-1])) && (end == len(code) || !isWord(code[end])) {
			at = append(at, i)
		}
	}
}

// isBareCall reports whether the name between before and after is a call of the global, not of a member or a definition.
func isBareCall(before, after []byte) bool {
	after = bytes.TrimSpace(after)
	if !bytes.HasPrefix(after, []byte("(")) {
		return false
	}
	if object, ok := bytes.CutSuffix(before, []byte(".")); ok && !bytes.HasSuffix(before, []byte("...")) {
		object = bytes.TrimSpace(object)
		name := lastWord(object)
		if !slices.Contains([]string{"window", "globalThis", "self"}, name) {
			return false
		}
		rest := bytes.TrimSpace(object[:len(object)-len(name)])
		return !bytes.HasSuffix(rest, []byte(".")) || bytes.HasSuffix(rest, []byte("..."))
	}
	word := lastWord(before)
	if word == "function" {
		return false
	}
	depth := 0
	for i, c := range after {
		switch c {
		case '(':
			depth++
		case ')':
			depth--
		}
		if depth > 0 {
			continue
		}
		tail := after[i+1:]
		if bytes.HasPrefix(bytes.TrimLeft(tail, " \t\r"), []byte("{")) { // a method body
			return false
		}
		if !bytes.HasPrefix(bytes.TrimSpace(tail), []byte(":")) || len(before) == 0 {
			return true
		}
		// A ':' follows: a method signature, unless a ternary got us here.
		if word != "" {
			return slices.Contains(tsKeywords, word)
		}
		return !strings.ContainsRune(`{,;}>])"`, rune(before[len(before)-1])) || bytes.HasSuffix(before, []byte("=>"))
	}
	return true
}
