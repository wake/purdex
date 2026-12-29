package archguard

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"path"
	"slices"
	"strconv"
	"strings"
)

var goTestSleep = rule{
	name:   "go-test-sleep",
	unit:   "處 time.Sleep",
	advice: "改成等條件成立（channel，或輪詢到逾時），不要睡固定時間",
	limit:  func(string) int { return 0 },
	count: func(files []sourceFile) (map[string]int, error) {
		isTest := func(p string) bool { return strings.HasSuffix(p, "_test.go") }
		return countGo(files, "Sleep", isTest, func(f *ast.File) (n int) {
			ast.Inspect(f, func(node ast.Node) bool {
				if call, ok := node.(*ast.CallExpr); ok && refersTo(f, call.Fun, "time", "Sleep") {
					n++
				}
				return true
			})
			return n
		})
	},
}

var responseHelpers = []string{"writeJSON", "writeJSONStatus", "writeJSONError", "writeErr", "writeError"}

var goResponseHelper = rule{
	name:   "go-response-helper",
	unit:   "個自己寫的回應函式",
	advice: "改用 internal/httpx 的 WriteJSON 或 WriteError",
	limit:  func(string) int { return 0 },
	count: func(files []sourceFile) (map[string]int, error) {
		isGo := func(p string) bool { return path.Ext(p) == ".go" && isProduction(p) }
		return countGo(files, "ResponseWriter", isGo, func(f *ast.File) (n int) {
			for _, decl := range f.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || !slices.Contains(responseHelpers, fn.Name.Name) || len(fn.Type.Params.List) == 0 {
					continue
				}
				if refersTo(f, fn.Type.Params.List[0].Type, "net/http", "ResponseWriter") {
					n++
				}
			}
			return n
		})
	},
}

// refersTo reports whether expr is name of the package pkg, under whatever name f imports it.
// shortcut: a local variable that hides the package name still counts, go/types when a real one appears.
func refersTo(f *ast.File, expr ast.Expr, pkg, name string) bool {
	sel, ok := ast.Unparen(expr).(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != name {
		return false
	}
	x, ok := sel.X.(*ast.Ident)
	return ok && slices.ContainsFunc(f.Imports, func(imp *ast.ImportSpec) bool {
		local := path.Base(pkg)
		if imp.Name != nil {
			local = imp.Name.Name
		}
		return local == x.Name && imp.Path.Value == strconv.Quote(pkg)
	})
}

// countGo sums count over the picked Go files, keyed by package directory.
func countGo(files []sourceFile, word string, pick func(string) bool, count func(*ast.File) int) (map[string]int, error) {
	counts := map[string]int{}
	for _, f := range files {
		// Parsing the whole repo costs seconds. The bare word: comments may sit around the dot.
		if !pick(f.path) || !bytes.Contains(f.data, []byte(word)) {
			continue
		}
		tree, err := parser.ParseFile(token.NewFileSet(), f.path, f.data, parser.SkipObjectResolution)
		if err != nil {
			return nil, err
		}
		if n := count(tree); n > 0 {
			counts[path.Dir(f.path)] += n
		}
	}
	return counts, nil
}
