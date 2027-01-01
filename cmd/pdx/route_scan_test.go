package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const thisModule = "github.com/wake/purdex/"

// routeScan reads the patterns given to Handle and HandleFunc out of the source of cmd and internal.
type routeScan struct {
	pkg    map[string]string              // dir → package name
	consts map[string]map[string]ast.Expr // dir → constant → its expression
	home   map[ast.Expr]*ast.File         // a constant's expression → the file whose imports it uses
}

// scanRoutes returns every pattern registered in the source. A pattern it cannot read fails the test: a new route is either
// tried by the tests that use this, or they are red.
func scanRoutes(t *testing.T) []string {
	t.Helper()
	s := routeScan{map[string]string{}, map[string]map[string]ast.Expr{}, map[ast.Expr]*ast.File{}}
	fset, files := token.NewFileSet(), map[*ast.File]string{}
	for _, top := range []string{"cmd", "internal"} {
		require.NoError(t, filepath.WalkDir(filepath.Join("..", "..", top), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() && d.Name() == "testdata" {
				return filepath.SkipDir
			}
			if d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return nil
			}
			f, err := parser.ParseFile(fset, p, nil, parser.SkipObjectResolution)
			if err != nil {
				return err
			}
			dir := strings.TrimPrefix(filepath.ToSlash(filepath.Dir(p)), "../../")
			files[f], s.pkg[dir] = dir, f.Name.Name
			s.addConsts(dir, f)
			return nil
		}))
	}
	var patterns []string
	for f, dir := range files {
		read := map[ast.Node]bool{}
		ast.Inspect(f, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok && len(call.Args) == 2 { // comes before its own selector
				pattern, ok := s.text(call.Args[0], f, dir)
				if read[call.Fun] = ok; ok && isRegister(call.Fun) {
					patterns = append(patterns, pattern)
				}
			}
			if e, ok := n.(ast.Expr); ok && isRegister(e) && !read[e] && !s.isOurs(e, f) { // also mux.Handle passed on as a value
				t.Errorf("%s: this route's pattern cannot be read from the source; register it with a string constant", fset.Position(n.Pos()))
			}
			return true
		})
	}
	require.Greater(t, len(patterns), 300, "the scan does not find the routes any more")
	return patterns
}

func isRegister(e ast.Expr) bool {
	sel, ok := e.(*ast.SelectorExpr)
	return ok && (sel.Sel.Name == "Handle" || sel.Sel.Name == "HandleFunc")
}

func (s routeScan) addConsts(dir string, f *ast.File) {
	if s.consts[dir] == nil {
		s.consts[dir] = map[string]ast.Expr{}
	}
	for _, d := range f.Decls {
		g, ok := d.(*ast.GenDecl)
		if !ok || g.Tok != token.CONST {
			continue
		}
		for _, spec := range g.Specs {
			v := spec.(*ast.ValueSpec)
			for i, name := range v.Names {
				if i < len(v.Values) {
					s.consts[dir][name.Name], s.home[v.Values[i]] = v.Values[i], f
				}
			}
		}
	}
}

// text is the value of a string expression made of literals, constants and +.
func (s routeScan) text(e ast.Expr, f *ast.File, dir string) (string, bool) {
	constant := func(dir, name string) (string, bool) {
		v, ok := s.consts[dir][name]
		if !ok {
			return "", false
		}
		return s.text(v, s.home[v], dir)
	}
	switch e := e.(type) {
	case *ast.BasicLit:
		v, err := strconv.Unquote(e.Value)
		return v, err == nil && e.Kind == token.STRING
	case *ast.ParenExpr:
		return s.text(e.X, f, dir)
	case *ast.BinaryExpr:
		a, okA := s.text(e.X, f, dir)
		b, okB := s.text(e.Y, f, dir)
		return a + b, okA && okB && e.Op == token.ADD
	case *ast.Ident:
		return constant(dir, e.Name)
	case *ast.SelectorExpr:
		x, ok := e.X.(*ast.Ident)
		if !ok {
			return "", false
		}
		if from, ours := s.ourPackage(x.Name, f); ours {
			return constant(from, e.Sel.Name)
		}
	}
	return "", false
}

// isOurs: the selector names something of one of this module's packages (a type called Handle), not a method of a mux.
func (s routeScan) isOurs(e ast.Expr, f *ast.File) bool {
	x, ok := e.(*ast.SelectorExpr).X.(*ast.Ident)
	if ok {
		_, ok = s.ourPackage(x.Name, f)
	}
	return ok
}

// ourPackage is the directory of the package of this module that f imports as name.
func (s routeScan) ourPackage(name string, f *ast.File) (string, bool) {
	for _, imp := range f.Imports {
		from, _ := strconv.Unquote(imp.Path.Value)
		dir, ours := strings.CutPrefix(from, thisModule)
		as := s.pkg[dir]
		if imp.Name != nil {
			as = imp.Name.Name
		}
		if ours && as == name {
			return dir, true
		}
	}
	return "", false
}
