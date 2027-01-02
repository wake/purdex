package testcmd

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/wwd/entry"
)

const limitedManifest = `
[entry]
mode = "rewrite"

[tasks.go-few]
run = "go test {packages}"
args = "packages"
local = "packages<=2"

[tasks.lint]
run = "make lint"
args = "none"
`

// What the hook is told (`pdx entry match`) and what `pdx test` then does with the rewritten call are one verdict: a call the entry
// does not call queued runs here, with the `--env` the hook adds to it, and one it calls queued is submitted (#4690).
func TestTheEntryAndPdxTestAgreeOnWhatIsQueued(t *testing.T) {
	root := repo(t, true)
	if err := os.WriteFile(filepath.Join(root, ".wwd/tasks.toml"), []byte(limitedManifest), 0o644); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(root, "nested") // a directory of the repository with a manifest of its own: nobody reads it
	for _, d := range []string{"a", "b", "c", "nested/.wwd", "nested/a"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(nested, ".wwd/tasks.toml"), []byte("[tasks.only-nested]\nrun = \"go test {packages}\"\nargs = \"packages\"\nlocal = true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitT(t, root, "add", "-A")
	gitT(t, root, "commit", "-q", "-m", "manifest")
	for _, c := range []struct {
		name, dir string
		argv      []string
		task      string
		queued    bool
	}{
		{"within the limit", root, []string{"go", "test", "./a", "./b"}, "go-few", false},
		{"over the limit", root, []string{"go", "test", "./a", "./b", "./c"}, "go-few", true},
		{"one pattern that expands", root, []string{"go", "test", "./a/..."}, "go-few", true},
		{"not a local task", root, []string{"make", "lint"}, "lint", true},
		{"beside a manifest that is not the repository's", nested, []string{"go", "test", "./a"}, "go-few", false},
	} {
		r := entry.Match(c.dir, c.argv)
		if r.Action != entry.ActionRewrite || r.Task != c.task || r.Queued != c.queued {
			t.Errorf("%s: the entry says %s %q queued=%v", c.name, r.Action, r.Task, r.Queued)
			continue
		}
		var line []string // as gate.js writes it (pdxTest)
		if !r.Queued {
			line = append(line, "--env", "FAKE_TOKEN")
		}
		line = append(append(line, r.Task), r.Args...)
		g, api := &fakeGate{}, &fakeAPI{job: doneJob("succeeded", ip(0), "", nil)}
		code, _, _ := run(t, Options{Args: args(t, line...), API: api, Gate: g, Dir: c.dir, Env: fakeEnv()})
		if code != ExitOK || (api.submitted > 0) != c.queued || slices.Contains(g.last.Env, "FAKE_TOKEN="+fakeValue) == c.queued {
			t.Errorf("%s: exit %d, submitted %d, but the entry said queued=%v", c.name, code, api.submitted, r.Queued)
		}
		// --detach is for a job of the queue: only a call that runs here is refused
		api = &fakeAPI{}
		code, _, _ = run(t, Options{Args: args(t, append([]string{"--detach", r.Task}, r.Args...)...), API: api, Gate: &fakeGate{}, Dir: c.dir, Env: fakeEnv()})
		if (code == ExitOK && api.submitted == 1) != c.queued {
			t.Errorf("%s, detached: exit %d, submitted %d, but the entry said queued=%v", c.name, code, api.submitted, r.Queued)
		}
	}
}

func TestTheEntryLeavesACommandPdxTestCannotRun(t *testing.T) {
	dir := t.TempDir() // a manifest and no repository
	if err := os.MkdirAll(filepath.Join(dir, ".wwd"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".wwd/tasks.toml"), []byte(limitedManifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := entry.Match(dir, []string{"make", "lint"}); r.Action != entry.ActionNone || r.Broken {
		t.Errorf("outside a repository: %s broken=%v, want none", r.Action, r.Broken)
	}
}
