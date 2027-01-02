package entry

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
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
	} {
		assert.Equal(t, ActionRewrite, Match(c.dir, c.argv).Action, name+", in the task's directory")
		assert.Equal(t, c.fromBelow, Match(c.below, c.argv).Action, name+", below it")
	}
}
