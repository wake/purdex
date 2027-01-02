package entry

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A relative path among the task's own words is relative to the task's directory: the same words typed below it name another place. `./...`
// in internal/wwd is that tree, not the whole repository (#4697).
func TestMatch_TheWholeTreeOfASubdirectoryIsNotTheRepositorys(t *testing.T) {
	sub := filepath.Join(purdexRoot(t), "internal", "wwd")
	for name, c := range map[string]struct {
		argv []string
		task string
	}{
		"./...":            {[]string{"go", "test", "./..."}, "go-changed"},
		"with run flags":   {[]string{"go", "test", "-count=1", "-p", "3", "./..."}, "go-changed"},
		"with -race":       {[]string{"go", "test", "-race", "./..."}, "go-race"},
		"with double dash": {[]string{"go", "test", "--timeout=5m", "./..."}, "go-changed"},
	} {
		r := matchPurdex(t, sub, c.argv)
		assert.Equal(t, ActionRewrite, r.Action, name)
		assert.Equal(t, c.task, r.Task, name)
		assert.Equal(t, []string{"./internal/wwd/..."}, r.Args, name)
		assert.True(t, r.Queued, name)
	}
}

// The same for any task with a relative path in its words, wherever it stands; the words that are no path match from below as before.
func TestMatch_ATaskWithARelativePathIsItsDirectorysAlone(t *testing.T) {
	root := repo(t, "deny")
	writeManifest(t, root, `
[entry]
mode = "deny"
[tasks.tree]
run  = "go test -json ./cmd/pdx/..."
args = "none"
[tasks.project]
run  = "pnpm tsc -p ../electron/tsconfig.json --noEmit"
cwd  = "spa"
args = "none"
[tasks.joined]
run  = "pnpm vitest run --config=./ci.ts"
cwd  = "spa"
args = "none"
[tasks.bare]
run  = "pnpm vitest run src/lib"
cwd  = "spa"
args = "none"
[tasks.absolute]
run  = "pnpm tsc -p /etc/ci.json"
args = "none"
[tasks.subtest]
run  = "go test -run TestA/sub {packages}"
args = "packages"
[tasks.vet]
run  = "go vet example.com/m/x"
args = "none"
[tasks.regexp]
run  = "go test -run .*Scan {packages}"
args = "packages"
[tasks.chdir]
run  = "go test -C fixtures/unit"
args = "none"
[tasks.gofile]
run  = "go vet cases/smoke.go"
args = "none"
[tasks.coverage]
run  = "go test -coverpkg=fmt,./lib {packages}"
args = "packages"
[tasks.overlay]
run  = "go test -overlay=ci/overlay.json {packages}"
args = "packages"
[tasks.overlaybuild]
run  = "go build --overlay=ci/overlay.json example.com/m/x"
args = "none"
[tasks.modfile]
run  = "go test -modfile ci/go.mod {packages}"
args = "packages"
[tasks.profile]
run  = "go test -pgo ci/cpu.pprof {packages}"
args = "packages"
[tasks.here]
run  = "go vet ."
args = "none"
`)
	spa := filepath.Join(root, "spa")
	for name, c := range map[string]struct {
		dir, below string
		argv       []string
		fromBelow  Action
	}{
		"a package pattern":          {root, filepath.Join(root, "internal"), []string{"go", "test", "./cmd/pdx/..."}, ActionDeny},
		"the value of a flag":        {spa, filepath.Join(spa, "src"), []string{"pnpm", "tsc", "-p", "../electron/tsconfig.json", "--noEmit"}, ActionDeny},
		"a value joined with =":      {spa, filepath.Join(spa, "src"), []string{"pnpm", "vitest", "run", "--config=./ci.ts"}, ActionDeny},
		"a path without the dot":     {spa, filepath.Join(spa, "src"), []string{"pnpm", "vitest", "run", "src/lib"}, ActionDeny},
		"an absolute path":           {root, spa, []string{"pnpm", "tsc", "-p", "/etc/ci.json"}, ActionRewrite},
		"go's -run is no path":       {root, filepath.Join(root, "internal"), []string{"go", "test", "-run", "TestA/sub", "./foo"}, ActionRewrite},
		"go's import path is no dir": {root, filepath.Join(root, "internal"), []string{"go", "vet", "example.com/m/x"}, ActionRewrite},
		"a regexp with a dot first":  {root, filepath.Join(root, "internal"), []string{"go", "test", "-run", ".*Scan", "./foo"}, ActionRewrite},
		"go's own directory":         {root, filepath.Join(root, "internal"), []string{"go", "test", "-C", "fixtures/unit"}, ActionDeny},
		"a file of go":               {root, filepath.Join(root, "internal"), []string{"go", "vet", "cases/smoke.go"}, ActionDeny},
		"a path in a list":           {root, filepath.Join(root, "internal"), []string{"go", "test", "-coverpkg=fmt,./lib", "./foo"}, ActionDeny},
		"an overlay":                 {root, filepath.Join(root, "internal"), []string{"go", "test", "-overlay=ci/overlay.json", "fmt"}, ActionDeny},
		"an overlay, two dashes":     {root, filepath.Join(root, "internal"), []string{"go", "build", "--overlay=ci/overlay.json", "example.com/m/x"}, ActionDeny},
		"another go.mod":             {root, filepath.Join(root, "internal"), []string{"go", "test", "-modfile", "ci/go.mod", "fmt"}, ActionDeny},
		"a profile":                  {root, filepath.Join(root, "internal"), []string{"go", "test", "-pgo", "ci/cpu.pprof", "fmt"}, ActionDeny},
		"the directory itself":       {root, filepath.Join(root, "internal"), []string{"go", "vet", "."}, ActionDeny},
	} {
		assert.Equal(t, ActionRewrite, Match(c.dir, c.argv).Action, name+", in the task's directory")
		assert.Equal(t, c.fromBelow, Match(c.below, c.argv).Action, name+", below it")
	}
}

// Below a linked directory `..` is two places: the one the path spells, and the one the system goes to (a tool that asks where it is gets
// the second). No command typed there is a task, and none of its paths is read as the other place (#4698).
func TestMatch_ADirectoryReachedThroughALinkMatchesNoTask(t *testing.T) {
	root := repo(t, "deny")
	for _, d := range []string{"x", "deep/x", "deep/child/sub", "spa/deep/child"} {
		require.NoError(t, os.MkdirAll(filepath.Join(root, d), 0o755))
	}
	for _, f := range []string{"spa/a.test.ts", "spa/deep/a.test.ts"} {
		require.NoError(t, os.WriteFile(filepath.Join(root, f), []byte("x"), 0o644))
	}
	require.NoError(t, os.Symlink(filepath.Join("deep", "child"), filepath.Join(root, "alias")))
	require.NoError(t, os.Symlink(filepath.Join("deep", "child"), filepath.Join(root, "spa", "alias")))
	require.NoError(t, os.Symlink(".", filepath.Join(root, "self"))) // the repository's root once more, inside it
	for name, c := range map[string]struct {
		cwd  string
		argv []string
	}{
		"a package":                        {"alias", []string{"go", "test", "../x"}},
		"a package, below the link":        {"alias/sub", []string{"go", "test", "../../x"}},
		"a file":                           {"spa/alias", []string{"pnpm", "vitest", "run", "../a.test.ts"}},
		"a file, below a link to the root": {"self/spa", []string{"pnpm", "vitest", "run", "../../self/spa/a.test.ts"}},
		"no path at all":                   {"alias", []string{"make", "lint"}},
	} {
		r := Match(filepath.Join(root, c.cwd), c.argv)
		assert.Equal(t, ActionDeny, r.Action, name)
		assert.Empty(t, r.Task, name)
	}
	// the same place by its own name is a directory like any other
	r := Match(filepath.Join(root, "deep", "child"), []string{"go", "test", "../x"})
	assert.Equal(t, ActionRewrite, r.Action)
	assert.Equal(t, []string{"./deep/x"}, r.Args)
	// a link above the repository changes nothing inside it
	outer := filepath.Join(t.TempDir(), "elsewhere")
	require.NoError(t, os.Symlink(filepath.Dir(root), outer))
	r = Match(filepath.Join(outer, filepath.Base(root), "deep", "child"), []string{"go", "test", "../x"})
	assert.Equal(t, ActionRewrite, r.Action)
	assert.Equal(t, []string{"./deep/x"}, r.Args)
}
