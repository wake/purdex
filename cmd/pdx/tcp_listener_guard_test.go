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

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The loopback tunnel refuses the port the request came in on, which is enough only while the daemon has one TCP listener
// (spec §3.5): through any other it would reach itself and skip the IP allow-list. A second one must be refused there too.

// tcpListens returns the line of every call in f that can open a TCP listener. A network that is not a literal counts.
func tcpListens(fset *token.FileSet, f *ast.File) []int {
	var lines []int
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		pkg := ""
		if id, ok := sel.X.(*ast.Ident); ok {
			pkg = id.Name
		}
		network := -1 // the argument naming the network; -1: always TCP
		switch name := sel.Sel.Name; {
		case strings.HasPrefix(name, "ListenAndServe"):
		case pkg == "net" && (name == "Listen" || name == "ListenTCP"), pkg == "tls" && name == "Listen":
			network = 0
		case name == "Listen" && len(call.Args) == 3: // (*net.ListenConfig).Listen(ctx, network, address)
			network = 1
		default:
			return true
		}
		if network >= 0 && len(call.Args) > network {
			if lit, ok := call.Args[network].(*ast.BasicLit); ok {
				if v, err := strconv.Unquote(lit.Value); err == nil && strings.HasPrefix(v, "unix") {
					return true
				}
			}
		}
		lines = append(lines, fset.Position(call.Pos()).Line)
		return true
	})
	return lines
}

func TestTCPListens_Detects(t *testing.T) {
	const src = `package x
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
}`
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "x.go", src, 0)
	require.NoError(t, err)
	assert.Equal(t, []int{3, 4, 5, 6, 7, 8, 9}, tcpListens(fset, f))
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
				if d.Name() == "testdata" || filepath.ToSlash(path) == "../../internal/wwd" { // wwd is its own process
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
