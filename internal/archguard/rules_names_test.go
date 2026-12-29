package archguard

import (
	"regexp"
	"slices"
	"strings"
)

var (
	// The second boundary splits a run of capitals from the next word: URLUtils is URL, Utils.
	camelBoundaries = []*regexp.Regexp{regexp.MustCompile(`([a-z0-9])([A-Z])`), regexp.MustCompile(`([A-Z])([A-Z][a-z])`)}
	vagueWords      = []string{"helper", "helpers", "util", "utils", "misc"}
)

var vagueNames = rule{
	name:   "vague-names",
	unit:   "個模糊的命名",
	advice: "檔名或目錄名改成說得出內容的詞，不要用 helper、util、misc",
	limit:  func(string) int { return 0 },
	count: func(files []sourceFile) (map[string]int, error) {
		counts := map[string]int{}
		for _, f := range files {
			if !isProduction(f.path) {
				continue
			}
			segments := strings.Split(f.path, "/")
			for i, name := range segments {
				if isVague(name) {
					counts[strings.Join(segments[:i+1], "/")] = 1
				}
			}
		}
		return counts, nil
	},
}

func isVague(name string) bool {
	for _, boundary := range camelBoundaries {
		name = boundary.ReplaceAllString(name, "$1-$2")
	}
	words := strings.FieldsFunc(strings.ToLower(name), func(c rune) bool { return strings.ContainsRune("-_.", c) })
	return slices.ContainsFunc(words, func(w string) bool { return slices.Contains(vagueWords, w) })
}
