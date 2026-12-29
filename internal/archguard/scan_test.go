package archguard

import (
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

var (
	scanRoots = []string{"cmd", "internal", "spa/src", "electron"}
	skipDirs  = []string{"node_modules", "testdata", "vendor", "dist", "out"}
	// .mjs is scanned but not required: the repo has none.
	scanExts     = []string{".go", ".ts", ".tsx", ".js", ".mjs"}
	requiredExts = scanExts[:4]
	testDirs     = []string{"__tests__", "__fixtures__", "__mocks__", "fixtures", "generated"}
)

// scan reads every source file under scanRoots, sorted by path. It fails when what was scanned cannot be trusted.
func scan(root string) ([]sourceFile, error) {
	var files []sourceFile
	seen := map[string]bool{}
	for _, dir := range scanRoots {
		top := filepath.Join(root, dir)
		if info, err := os.Lstat(top); err != nil || !info.IsDir() {
			return nil, fmt.Errorf("掃描目錄 %s 不在或不是目錄", dir)
		}
		err := filepath.WalkDir(top, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				if p != top && slices.Contains(skipDirs, d.Name()) {
					return fs.SkipDir
				}
				return nil
			}
			ext := filepath.Ext(p)
			if !d.Type().IsRegular() || !slices.Contains(scanExts, ext) {
				return nil
			}
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(root, p)
			if err != nil {
				return err
			}
			seen[ext] = true
			files = append(files, sourceFile{path: filepath.ToSlash(rel), data: data})
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("掃描 %s 失敗：%w", dir, err)
		}
	}
	for _, ext := range requiredExts {
		if !seen[ext] {
			return nil, fmt.Errorf("一個 %s 檔都沒掃到", ext)
		}
	}
	slices.SortFunc(files, func(a, b sourceFile) int { return strings.Compare(a.path, b.path) })
	return files, nil
}

// isProduction is spec §3.1 「非測試檔」.
func isProduction(p string) bool {
	dirs := strings.Split(path.Dir(p), "/")
	base, ext := path.Base(p), path.Ext(p)
	switch {
	case p == "cmd/pdx/plugin/purdex/hooks/prompts.js",
		strings.HasSuffix(base, "_test.go"),
		strings.Contains(base, ".test."), strings.Contains(base, ".spec."), strings.Contains(base, ".test-helpers."),
		strings.HasPrefix(p, "spa/src/") && strings.HasPrefix(base, "test-") && ext == ".ts",
		ext == ".go" && strings.HasSuffix(dirs[len(dirs)-1], "test"):
		return false
	}
	return !slices.ContainsFunc(dirs, func(d string) bool { return slices.Contains(testDirs, d) })
}
