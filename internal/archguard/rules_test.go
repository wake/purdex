package archguard

import (
	"bytes"
	"path"
)

var rules = []rule{fileLines, goTestSleep, goResponseHelper, spaBareFetch, spaBareLocalStorage, vagueNames}

var fileLines = rule{
	name:   "file-lines",
	unit:   "行",
	advice: "把新增的部分放到別的檔",
	limit: func(key string) int {
		switch path.Ext(key) {
		case ".ts":
			return 500
		case ".tsx":
			return 400
		}
		return 800
	},
	floor: 800,
	count: func(files []sourceFile) (map[string]int, error) {
		counts := map[string]int{}
		for _, f := range files {
			if isProduction(f.path) {
				counts[f.path] = bytes.Count(f.data, []byte("\n"))
			}
		}
		return counts, nil
	},
}
