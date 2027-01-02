package entry

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/wwd/manifest"
	"github.com/wake/purdex/internal/wwd/submit"
)

func purdexRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("../../..")
	require.NoError(t, err)
	return root
}

// matchPurdex is Match in this repository, with its manifest read from the tree: the workspace of a queued job may have no .git.
func matchPurdex(t *testing.T, cwd string, argv []string) Result {
	t.Helper()
	root := purdexRoot(t)
	m, err := manifest.Load(filepath.Join(root, submit.ManifestPath))
	require.NoError(t, err)
	canon := normalize(argv)
	if !isFamily(canon) {
		return Result{Action: ActionNone}
	}
	return decide(root, cwd, canon, m)
}

// With the purdex manifest as it is, the commands of the S2-b0b report (mlab, 764): a recursive pattern is not "a package", so it must never
// be the local task (go-pkg: a light slot, the whole suite), and a flag that only says how to run must not keep a command from its task.
func TestMatch_RecursivePatternsAreNotLocal(t *testing.T) {
	root := purdexRoot(t)
	for name, c := range map[string]struct {
		argv   []string
		task   string
		args   []string
		queued bool
	}{
		"the whole tree is go-all, through the queue":                    {[]string{"go", "test", "./..."}, "go-all", nil, true},
		"a recursive pattern is go-changed, through the queue":           {[]string{"go", "test", "./internal/..."}, "go-changed", []string{"./internal/..."}, true},
		"two recursive patterns are go-changed":                          {[]string{"go", "test", "./cmd/...", "./internal/wwd/..."}, "go-changed", []string{"./cmd/...", "./internal/wwd/..."}, true},
		"-count=1 does not keep the whole tree from go-all":              {[]string{"go", "test", "-count=1", "./..."}, "go-all", nil, true},
		"-race stays go-race":                                            {[]string{"go", "test", "-race", "./internal/wwd/wire/"}, "go-race", []string{"./internal/wwd/wire/"}, true},
		"-race on the whole tree is go-race, not an ad-hoc job":          {[]string{"go", "test", "-race", "./..."}, "go-race", []string{"./..."}, true},
		"one package is still the local task":                            {[]string{"go", "test", "./internal/wwd/wire/"}, "go-pkg", []string{"./internal/wwd/wire/"}, false},
		"-v does not keep one package from the local task":               {[]string{"go", "test", "-v", "./internal/wwd/wire/"}, "go-pkg", []string{"./internal/wwd/wire/"}, false},
		"-p 3 (two words) does not keep one package from the local task": {[]string{"go", "test", "-p", "3", "./internal/wwd/wire/"}, "go-pkg", []string{"./internal/wwd/wire/"}, false},
		"-timeout 5m and -count 1 (two words each) do not either":        {[]string{"go", "test", "-timeout", "5m", "-count", "1", "./internal/wwd/wire/"}, "go-pkg", []string{"./internal/wwd/wire/"}, false},
		"-json -failfast -parallel=2 do not either":                      {[]string{"go", "test", "-json", "-failfast", "-parallel=2", "./internal/wwd/wire/"}, "go-pkg", []string{"./internal/wwd/wire/"}, false},
		"-count=1 -v on the whole tree is still go-all":                  {[]string{"go", "test", "-count=1", "-v", "./..."}, "go-all", nil, true},
	} {
		r := matchPurdex(t, root, c.argv)
		assert.Equal(t, ActionRewrite, r.Action, name)
		assert.Equal(t, c.task, r.Task, name)
		assert.Equal(t, c.args, r.Args, name)
		assert.Equal(t, c.queued, r.Queued, name)
	}
}

// The typed -p, -timeout and -count are replaced by the task's own values, also when the task writes the flag (#3711 R1): go-all has -p 3 and
// -timeout 30m, and `go test -p 4 ./...` is still go-all, not go-changed (which has no -p).
func TestMatch_RunFlagsAreReplacedByTheTasksOwnValues(t *testing.T) {
	root := purdexRoot(t)
	for name, argv := range map[string][]string{
		"-p with another value":                {"go", "test", "-p", "4", "./..."},
		"-p= with another value":               {"go", "test", "-p=1", "./..."},
		"-timeout with another value":          {"go", "test", "-timeout", "5m", "./..."},
		"-timeout= with another value":         {"go", "test", "-timeout=90m", "./..."},
		"both, and -count":                     {"go", "test", "-p", "1", "-timeout", "1h", "-count=2", "./..."},
		"-json (the task has it) with a value": {"go", "test", "-json=false", "./..."},
	} {
		r := matchPurdex(t, root, argv)
		assert.Equal(t, ActionRewrite, r.Action, name)
		assert.Equal(t, "go-all", r.Task, name)
		assert.True(t, r.Queued, name)
	}
}

// Go reads `--flag` as `-flag` (#3711 R2): the double-dash spelling of a run-only flag must not keep the command from its task, and the
// double-dash spelling of a flag that picks what runs must not slip past the check on it.
func TestMatch_DoubleDashFlagsAreTheSameFlags(t *testing.T) {
	root := purdexRoot(t)
	for name, argv := range map[string][]string{
		"--count=1":             {"go", "test", "--count=1", "./..."},
		"--count 1":             {"go", "test", "--count", "1", "./..."},
		"--p 4 --timeout=5m":    {"go", "test", "--p", "4", "--timeout=5m", "./..."},
		"--json --v --failfast": {"go", "test", "--json", "--v", "--failfast", "./..."},
		"--parallel=2":          {"go", "test", "--parallel=2", "./..."},
		"-test.count=1 (alias)": {"go", "test", "-test.count=1", "./..."},
		"--test.timeout=5m":     {"go", "test", "--test.timeout=5m", "./..."},
	} {
		r := matchPurdex(t, root, argv)
		assert.Equal(t, ActionRewrite, r.Action, name)
		assert.Equal(t, "go-all", r.Task, name)
		assert.True(t, r.Queued, name)
	}
	// the full e2e command, spelled with double dashes, is still the e2e task
	e2e := matchPurdex(t, root, []string{"go", "test", "--tags", "e2e", "--run", "TestE2E", "--count=1", "--timeout", "20m", "./cmd/wwd/"})
	assert.Equal(t, "e2e", e2e.Task)
	// ... and what picks what runs cannot be left out by writing it with two dashes
	for name, argv := range map[string][]string{
		"--tags without -run":                             {"go", "test", "--tags", "e2e", "./cmd/wwd/"},
		"--run on the whole tree":                         {"go", "test", "--run", "TestX", "./..."},
		"-test.run on the whole tree":                     {"go", "test", "-test.run", "TestX", "./..."},
		"-test.tags is -tags":                             {"go", "test", "-test.tags", "e2e", "./cmd/wwd/"},
		"--race on the whole tree is go-race, not go-all": {"go", "test", "--race", "./..."},
	} {
		r := matchPurdex(t, root, argv)
		assert.NotEqual(t, "e2e", r.Task, name)
		assert.NotEqual(t, "go-all", r.Task, name)
		assert.NotEqual(t, "go-pkg", r.Task, name)
	}
	// a lone -- ends the flags: what follows is not a flag, and nothing after it is rewritten
	assert.NotEqual(t, "go-all", matchPurdex(t, root, []string{"go", "test", "--", "--count=1", "./..."}).Task)
}

// The value of a flag that takes one is its value, whatever it looks like: `-run ./...` runs the tests matching that regexp in the current
// package. The hint must not call it the whole tree (#3711 R2).
func TestMatch_TheHintDoesNotTakeAFlagValueForAPackage(t *testing.T) {
	root := purdexRoot(t)
	for name, argv := range map[string][]string{
		"-run with a path-shaped value":  {"go", "test", "-run", "./..."},
		"-tags with a path-shaped value": {"go", "test", "-tags", "./...", "-cover"},
		"-skip with a path-shaped value": {"go", "test", "-skip", "./...", "-cover"},
		"-run=… joined":                  {"go", "test", "-run=./...", "-cover"},
		"-list with a path-shaped value": {"go", "test", "-list", "./...", "-cover"},
		"-list as the last words":        {"go", "test", "-list", "./..."},
		"-memprofilerate":                {"go", "test", "-memprofilerate", "./...", "-cover"},
		"-test.list (the -test. alias)":  {"go", "test", "-test.list", "./..."},
		"-test.run (the -test. alias)":   {"go", "test", "-test.run", "./..."},
		"-buildmode (a build flag)":      {"go", "test", "-buildmode", "./..."},
		"-toolexec (a build flag)":       {"go", "test", "-toolexec", "./..."},
		"-C (a build flag)":              {"go", "test", "-C", "./..."},
		"-pgo (a build flag)":            {"go", "test", "-pgo", "./..."},
	} {
		r := matchPurdex(t, root, argv)
		assert.NotEqual(t, "go-all", r.Hint, name+": ./... is a value here, not the whole tree")
	}
}

// Only the test flags of `go help testflag` take the optional test. prefix: -test.p is not -p (it is an unknown flag, handed to the test
// program, where the command fails), so it must not be read as the run-only flag and dropped, leaving one package for the local task (#3711).
func TestMatch_OnlyTestFlagsTakeTheTestPrefix(t *testing.T) {
	root := purdexRoot(t)
	for name, argv := range map[string][]string{
		"-test.p is not -p":             {"go", "test", "./internal/wwd/entry/", "-test.p", "1"},
		"-test.p= is not -p":            {"go", "test", "./internal/wwd/entry/", "-test.p=1"},
		"-test.tags is not -tags":       {"go", "test", "-test.tags=e2e", "./internal/wwd/entry/"},
		"-test.race is not -race":       {"go", "test", "-test.race", "./internal/wwd/entry/"},
		"-test.nosuchflag":              {"go", "test", "-test.nosuchflag", "./internal/wwd/entry/"},
		"--test.p (two dashes) neither": {"go", "test", "--test.p", "1", "./internal/wwd/entry/"},
	} {
		r := matchPurdex(t, root, argv)
		assert.NotEqual(t, ActionRewrite, r.Action, name+": an unknown flag is not read as a run-only one and dropped")
	}
	// the flags that do take the prefix still do
	r := matchPurdex(t, root, []string{"go", "test", "-test.v", "-test.count=1", "./internal/wwd/entry/"})
	assert.Equal(t, "go-pkg", r.Task)
	assert.Equal(t, ActionRewrite, r.Action)
}

// A flag that picks what runs, or that is not a way of running at all, is another command: it is not the task, whatever else matches.
func TestMatch_FlagsThatChangeWhatRunsAreNotIgnored(t *testing.T) {
	root := purdexRoot(t)
	for name, argv := range map[string][]string{
		"-run on the whole tree":      {"go", "test", "-run", "TestX", "./..."},
		"-tags on the whole tree":     {"go", "test", "-tags", "e2e", "./..."},
		"-cover on the whole tree":    {"go", "test", "-cover", "./..."},
		"-shuffle on a package":       {"go", "test", "-shuffle=on", "./internal/wwd/wire/"},
		"-run on a recursive pattern": {"go", "test", "-run", "TestX", "./internal/..."},
	} {
		r := matchPurdex(t, root, argv)
		assert.NotEqual(t, ActionRewrite, r.Action, name+": must not become a task that runs something else")
		assert.NotEmpty(t, r.Hint, name)
		assert.NotEqual(t, "e2e", r.Hint, name+": the hint must name a task that is near the command")
	}
	// the mode of the purdex manifest is rewrite: an undeclared command is an ad-hoc job, here, on a heavy slot
	assert.Equal(t, ActionAdhoc, matchPurdex(t, root, []string{"go", "test", "-run", "TestX", "./..."}).Action)
}

// The hint is the task nearest to the command: its plain words agree the longest. A flag of the command that only says how to run, and the
// flags of the task, are not words of that comparison.
func TestMatch_TheHintIsTheNearestTask(t *testing.T) {
	root := purdexRoot(t)
	assert.Equal(t, "go-all", matchPurdex(t, root, []string{"go", "test", "-run", "TestX", "-count=1", "./..."}).Hint)
}

// The guard on the purdex manifest: whatever the recursive pattern, it never comes out as a task that does not go through the queue.
func TestMatch_NoRecursivePatternIsEverLocal(t *testing.T) {
	root := purdexRoot(t)
	patterns := []string{"./...", "...", "./internal/...", "./cmd/...", "internal/wwd/...", "./internal/wwd/entry/...", "./spa/..."}
	for _, p := range patterns {
		for _, flags := range [][]string{nil, {"-count=1"}, {"-v"}, {"-race"}, {"-p", "2", "-timeout", "1m"}} {
			argv := append(append([]string{"go", "test"}, flags...), p)
			r := matchPurdex(t, root, argv)
			if r.Action == ActionRewrite {
				assert.True(t, r.Queued, strings.Join(argv, " ")+" became the local task "+r.Task)
			}
		}
	}
}
