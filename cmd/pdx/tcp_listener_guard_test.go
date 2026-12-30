package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The loopback tunnel refuses the port the request came in on, which is enough only while the daemon has one TCP listener
// (spec §3.5): through any other it would reach itself and skip the IP allow-list. A second one must be refused there too.

// tcpListens returns the line of every use in f that can open a TCP listener: called or only referred to, whatever the
// package is imported as. A network that is not a literal counts.
func tcpListens(fset *token.FileSet, f *ast.File) []int {
	var lines []int
	add := func(n ast.Node) { lines = append(lines, fset.Position(n.Pos()).Line) }
	listeners := map[string][]string{"net": {"Listen", "ListenTCP", "FileListener"}, "crypto/tls": {"Listen"}}
	imported := map[string][]string{} // the name in this file -> its listener functions
	for _, im := range f.Imports {
		p, _ := strconv.Unquote(im.Path.Value)
		if listeners[p] == nil {
			continue
		}
		name := path.Base(p)
		if im.Name != nil {
			name = im.Name.Name
		}
		if name == "." { // its functions could not be told from local ones
			add(im)
		}
		imported[name] = listeners[p]
	}
	unix := map[ast.Expr]bool{} // functions called with a literal unix network
	ast.Inspect(f, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			network := 0
			if len(call.Args) == 3 { // (*net.ListenConfig).Listen(ctx, network, address), or tls.Listen
				if lit, ok := call.Args[0].(*ast.BasicLit); !ok || lit.Kind != token.STRING {
					network = 1
				}
			}
			if len(call.Args) > network {
				if lit, ok := call.Args[network].(*ast.BasicLit); ok && strings.HasPrefix(strings.Trim(lit.Value, "\"`"), "unix") {
					unix[call.Fun] = true
				}
			}
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Listen" && len(call.Args) == 3 && !unix[sel] {
				if id, ok := sel.X.(*ast.Ident); !ok || imported[id.Name] == nil {
					add(sel)
				}
			}
		}
		if sel, ok := n.(*ast.SelectorExpr); ok && !unix[sel] {
			id, _ := sel.X.(*ast.Ident)
			if strings.HasPrefix(sel.Sel.Name, "ListenAndServe") || id != nil && slices.Contains(imported[id.Name], sel.Sel.Name) {
				add(sel)
			}
		}
		return true
	})
	return lines
}

func TestTCPListens_Detects(t *testing.T) {
	const src = `package x
import ("net"; "crypto/tls"; n2 "net")
func f() {
	net.Listen("tcp", a)
	net.Listen(network, a)
	net.ListenTCP("tcp4", a)
	lc.Listen(ctx, "tcp", a)
	http.ListenAndServe(a, nil)
	srv.ListenAndServeTLS(c, k)
	tls.Listen("tcp", a, cfg)
	net.Listen("unix", p)
	lc.Listen(ctx, "unix", p)
	modevents.Listen(p)
	n2.Listen("tcp", a)
	open := net.Listen
	n2.Listen("unix", p)
}`
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "x.go", src, 0)
	require.NoError(t, err)
	assert.Equal(t, []int{4, 5, 6, 7, 8, 9, 10, 14, 15}, tcpListens(fset, f))

	f, err = parser.ParseFile(fset, "dot.go", "package x\nimport . \"net\"", 0)
	require.NoError(t, err)
	assert.Equal(t, []int{2}, tcpListens(fset, f))
}

func TestDaemonHasOneTCPListener(t *testing.T) {
	found := map[string]int{}
	uses := map[string]int{} // references to listenWithReuseAddr besides its declaration
	for _, root := range []string{"../../cmd/pdx", "../../internal"} {
		require.NoError(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				if d.Name() == "testdata" || filepath.ToSlash(path) == "../../internal/wwd/daemon" { // wwd's own process
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			fset := token.NewFileSet()
			f, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				return err
			}
			rel := strings.TrimPrefix(filepath.ToSlash(path), "../../")
			if n := len(tcpListens(fset, f)); n > 0 {
				found[rel] = n
			}
			ast.Inspect(f, func(n ast.Node) bool {
				switch n := n.(type) {
				case *ast.FuncDecl:
					if n.Name.Name == "listenWithReuseAddr" {
						uses[rel]-- // its own name is not a use
					}
				case *ast.Ident:
					if n.Name == "listenWithReuseAddr" {
						uses[rel]++
					}
				}
				return true
			})
			return nil
		}))
	}
	assert.Equal(t, map[string]int{"cmd/pdx/listener.go": 1}, found, "a new TCP listener must also be refused by internal/module/loopback (own_port)")
	for k, v := range uses {
		if v == 0 {
			delete(uses, k)
		}
	}
	assert.Equal(t, map[string]int{"cmd/pdx/main.go": 1}, uses, "listenWithReuseAddr has one caller")
}
