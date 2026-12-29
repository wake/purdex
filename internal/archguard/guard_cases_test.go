package archguard

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const flPath = "internal/archguard/baseline/file-lines.txt"

func writeFile(t *testing.T, root, path, content string) {
	t.Helper()
	full := filepath.Join(root, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func writeLines(t *testing.T, root, path string, n int) {
	t.Helper()
	writeFile(t, root, path, strings.Repeat("x\n", n))
}

func readFile(t *testing.T, root, path string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, path))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func remove(t *testing.T, root, path string) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(root, path)); err != nil {
		t.Fatal(err)
	}
}

func fillRepo(t *testing.T, root string, files map[string]int) {
	t.Helper()
	for _, p := range []string{"cmd/x/main.go", "internal/x/x.go", "spa/src/a.ts", "spa/src/b.tsx", "electron/main.js"} {
		writeLines(t, root, p, 1)
	}
	for p, n := range files {
		writeLines(t, root, p, n)
	}
}

func fakeRepo(t *testing.T, files map[string]int) string {
	t.Helper()
	root := t.TempDir()
	fillRepo(t, root, files)
	return root
}

// git writes only to the fake repo at root: gitCmd drops the variables that would point it elsewhere.
func git(t *testing.T, root string, args ...string) string {
	t.Helper()
	out, err := gitCmd(root, append([]string{"-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}

func commit(t *testing.T, root string) {
	t.Helper()
	git(t, root, "add", "-A")
	git(t, root, "commit", "-q", "-m", "c")
}

func gitInit(t *testing.T, root string) {
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_SYSTEM", "/dev/null")
	t.Setenv("GIT_CONFIG_COUNT", "0")
	t.Setenv("GIT_CONFIG_PARAMETERS", "")
	git(t, root, "init", "-q", "-b", "main")
	commit(t, root)
	git(t, root, "update-ref", "refs/remotes/origin/main", "HEAD")
}

func wantMsgs(t *testing.T, kind string, msgs []string, subs ...string) {
	t.Helper()
	all := strings.Join(msgs, "\n")
	for _, s := range subs {
		if !strings.Contains(all, s) {
			t.Errorf("%s %q lacks %q", kind, msgs, s)
		}
	}
}

func wantRed(t *testing.T, rep report, subs ...string) {
	t.Helper()
	if len(rep.red) == 0 {
		t.Errorf("green, want red; notes %q", rep.notes)
		return
	}
	wantMsgs(t, "red", rep.red, subs...)
}

func wantGreen(t *testing.T, rep report, notes ...string) {
	t.Helper()
	if len(rep.red) != 0 {
		t.Errorf("red %q, want green", rep.red)
	}
	wantMsgs(t, "notes", rep.notes, notes...)
}

func TestIsProduction(t *testing.T) {
	yes := []string{"internal/a/b.go", "spa/src/lib/latest.ts", "spa/src/lib/contest-x.ts", "electron/main.ts",
		"electron/test-x.ts", "cmd/pdx/plugin/purdex/hooks/register.js"}
	no := []string{"internal/a/b_test.go", "internal/gate/gatetest/x.go", "spa/src/a.test.ts", "spa/src/a.spec.tsx",
		"spa/src/a.test-helpers.ts", "spa/src/test-setup.ts", "spa/src/lib/nex/test-cwd.ts", "spa/src/__tests__/a.ts",
		"spa/src/__fixtures__/a.ts", "spa/src/__mocks__/a.ts", "spa/src/fixtures/a.ts", "spa/src/generated/a.ts",
		"cmd/pdx/plugin/purdex/hooks/prompts.js"}
	for _, p := range yes {
		if !isProduction(p) {
			t.Errorf("isProduction(%q) = false", p)
		}
	}
	for _, p := range no {
		if isProduction(p) {
			t.Errorf("isProduction(%q) = true", p)
		}
	}
}

func TestScan(t *testing.T) {
	root := fakeRepo(t, map[string]int{"spa/src/a b.ts": 1, "spa/src/z/x.mjs": 1, "spa/src/readme.md": 1,
		"spa/src/node_modules/n.ts": 1, "spa/src/testdata/n.ts": 1, "internal/vendor/n.ts": 1, "spa/src/dist/n.ts": 1, "electron/out/n.ts": 1})
	if err := os.Symlink("a.ts", filepath.Join(root, "spa/src/link.ts")); err != nil {
		t.Fatal(err)
	}
	files, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, f := range files {
		got = append(got, f.path)
	}
	want := []string{"cmd/x/main.go", "electron/main.js", "internal/x/x.go", "spa/src/a b.ts", "spa/src/a.ts", "spa/src/b.tsx", "spa/src/z/x.mjs"}
	if !slices.Equal(got, want) {
		t.Errorf("scan = %q, want %q", got, want)
	}

	for _, c := range []struct{ removed, want string }{
		{"electron", "electron"},
		{"spa/src/b.tsx", ".tsx"},
		{"spa/src/a.ts", ".ts"},
		{"electron/main.js", ".js"},
	} {
		root := fakeRepo(t, nil)
		remove(t, root, c.removed)
		if _, err := scan(root); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("without %s: error %v, want one naming %q", c.removed, err, c.want)
		}
	}
	root = fakeRepo(t, map[string]int{"spa/src/locked.ts": 1})
	if err := os.Chmod(filepath.Join(root, "spa/src/locked.ts"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(filepath.Join(root, "spa/src/locked.ts")); err != nil { // root can read it all the same
		if _, err := scan(root); err == nil || !strings.Contains(err.Error(), "locked.ts") {
			t.Errorf("unreadable file: %v", err)
		}
	}
	for _, name := range []string{"a\tb.ts", "a\nb.ts", "a\rb.ts"} { // the baseline cannot hold them
		root := fakeRepo(t, map[string]int{"spa/src/" + name: 1})
		if _, err := scan(root); err == nil || !strings.Contains(err.Error(), "控制字元") {
			t.Errorf("%q: %v", name, err)
		}
	}
	root = fakeRepo(t, nil)
	remove(t, root, "cmd/x/main.go")
	remove(t, root, "internal/x/x.go")
	if _, err := scan(root); err == nil || !strings.Contains(err.Error(), ".go") {
		t.Errorf("without .go: %v", err)
	}
}

func TestFileLines(t *testing.T) {
	counts, err := fileLines.count([]sourceFile{
		{"internal/a.go", []byte("a\n\nb")},
		{"internal/a_test.go", []byte("a\n")},
	})
	if err != nil || len(counts) != 1 || counts["internal/a.go"] != 2 {
		t.Errorf("count = %v, %v", counts, err)
	}
	if got := fileLines.limit("a/b.mjs"); got != 800 {
		t.Errorf("limit(.mjs) = %d", got)
	}
}

// big is over the Go threshold in every case below that needs one.
const big = "internal/x/big.go"

func bigRepo(t *testing.T, lines int, baseline string) string {
	t.Helper()
	root := fakeRepo(t, map[string]int{big: lines})
	writeFile(t, root, flPath, baseline)
	return root
}

func TestRunGuard(t *testing.T) {
	run := func(root string, update bool) report { return runGuard(root, []rule{fileLines}, update, true) }

	t.Run("missing baseline", func(t *testing.T) {
		wantRed(t, run(fakeRepo(t, nil), false), "git checkout", "arch-guard-tighten")
	})
	t.Run("generate", func(t *testing.T) {
		root := fakeRepo(t, map[string]int{big: 900})
		gitInit(t, root)
		wantGreen(t, run(root, true))
		if got := readFile(t, root, flPath); got != big+"\t900\n" {
			t.Errorf("baseline = %q", got)
		}
		wantGreen(t, run(root, false))
	})
	t.Run("over cap, no git", func(t *testing.T) {
		rep := run(bigRepo(t, 878, big+"\t870\n"), false)
		wantRed(t, rep, big, "878")
		wantMsgs(t, "notes", rep.notes, "跳過", ".git")
	})
	t.Run("no git, clean", func(t *testing.T) {
		wantGreen(t, run(bigRepo(t, 870, big+"\t870\n"), false), "跳過", ".git")
	})
	t.Run("no origin/main", func(t *testing.T) {
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		git(t, root, "update-ref", "-d", "refs/remotes/origin/main")
		wantGreen(t, run(root, false), "跳過", "origin/main")
	})
	t.Run("inside another repo", func(t *testing.T) {
		outer := t.TempDir()
		root := filepath.Join(outer, "sub")
		fillRepo(t, root, map[string]int{big: 900})
		writeFile(t, root, flPath, big+"\t850\n")
		writeFile(t, outer, flPath, big+"\t850\n")
		gitInit(t, outer)
		writeFile(t, root, flPath, big+"\t900\n")
		wantGreen(t, run(root, false), "跳過", ".git")
	})
	t.Run("no common ancestor", func(t *testing.T) {
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		other := git(t, root, "commit-tree", "HEAD^{tree}", "-m", "other")
		git(t, root, "update-ref", "refs/remotes/origin/main", other)
		wantRed(t, run(root, false), "merge-base")
	})
	t.Run("can tighten", func(t *testing.T) {
		root := bigRepo(t, 850, big+"\t870\n")
		wantGreen(t, run(root, false), big, "可以收緊")
		if got := readFile(t, root, flPath); got != big+"\t870\n" {
			t.Errorf("baseline changed: %q", got)
		}
	})
	t.Run("tighten", func(t *testing.T) {
		root := bigRepo(t, 850, big+"\t870\n")
		for range 2 {
			wantGreen(t, run(root, true))
			if got := readFile(t, root, flPath); got != big+"\t850\n" {
				t.Errorf("baseline = %q", got)
			}
		}
	})
	t.Run("update refuses", func(t *testing.T) {
		count := rule{name: "file-count", unit: "個", advice: "少加檔", limit: func(string) int { return 0 },
			count: func(files []sourceFile) (map[string]int, error) { return map[string]int{"files": len(files)}, nil }}
		root := bigRepo(t, 850, big+"\t870\n")
		writeFile(t, root, baselinePath("file-count"), "files\t1\n")
		wantRed(t, runGuard(root, []rule{fileLines, count}, true, true), "files")
		if got := readFile(t, root, flPath); got != big+"\t870\n" {
			t.Errorf("file-lines written: %q", got)
		}
		if got := readFile(t, root, baselinePath("file-count")); got != "files\t1\n" {
			t.Errorf("file-count written: %q", got)
		}
	})
	raised := func(t *testing.T, line string) report {
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		writeLines(t, root, big, 878)
		writeFile(t, root, flPath, line)
		return run(root, false)
	}
	t.Run("raised", func(t *testing.T) {
		wantRed(t, raised(t, big+"\t878\n"), big, "放寬")
	})
	t.Run("raised with reason", func(t *testing.T) {
		wantGreen(t, raised(t, big+"\t878\t#1 原因\n"), "#1 原因")
	})
	t.Run("count only", func(t *testing.T) { // go-changed and go-all: the result depends on the files alone
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		writeLines(t, root, big, 878)
		wantRed(t, runGuard(root, []rule{fileLines}, false, false), big, "878")
		writeFile(t, root, flPath, big+"\t878\n")
		wantGreen(t, runGuard(root, []rule{fileLines}, false, false), "pdx test arch-guard")
	})
	t.Run("misleading local ref", func(t *testing.T) {
		root := bigRepo(t, 850, big+"\t900\n")
		gitInit(t, root)
		git(t, root, "branch", "origin/main") // git resolves the short name to this one first
		writeFile(t, root, flPath, big+"\t850\n")
		commit(t, root)
		git(t, root, "update-ref", "refs/remotes/origin/main", "HEAD")
		writeLines(t, root, big, 860)
		writeFile(t, root, flPath, big+"\t860\n")
		wantRed(t, run(root, false), big, "放寬")
	})
	t.Run("write fails", func(t *testing.T) {
		root := bigRepo(t, 850, big+"\t870\n")
		if err := os.Mkdir(filepath.Join(root, flPath+".tmp"), 0o755); err != nil { // in the way of the temporary file
			t.Fatal(err)
		}
		wantRed(t, run(root, true), "寫不進")
		if got := readFile(t, root, flPath); got != big+"\t870\n" {
			t.Errorf("baseline = %q", got)
		}
	})
	t.Run("rebuilt", func(t *testing.T) {
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		writeLines(t, root, big, 878)
		remove(t, root, flPath)
		wantRed(t, run(root, true), big, "放寬")
		if _, err := os.Stat(filepath.Join(root, flPath)); !os.IsNotExist(err) {
			t.Errorf("baseline was written: %v", err)
		}
	})
	t.Run("rebuilt, same", func(t *testing.T) {
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		remove(t, root, flPath)
		wantGreen(t, run(root, true))
		if got := readFile(t, root, flPath); got != big+"\t870\n" {
			t.Errorf("baseline = %q", got)
		}
	})
	t.Run("renamed", func(t *testing.T) {
		const renamed = "internal/x/new.go"
		root := bigRepo(t, 870, big+"\t870\n")
		gitInit(t, root)
		if err := os.Rename(filepath.Join(root, big), filepath.Join(root, renamed)); err != nil {
			t.Fatal(err)
		}
		wantRed(t, run(root, false), renamed)
		writeFile(t, root, flPath, big+"\t870\n"+renamed+"\t870\t改名自 big.go\n")
		wantGreen(t, run(root, false), big+" 可以收緊")
	})
	t.Run("main tightened", func(t *testing.T) {
		root := bigRepo(t, 850, big+"\t870\n")
		gitInit(t, root)
		git(t, root, "switch", "-q", "-c", "feature")
		writeLines(t, root, big, 860)
		commit(t, root)
		wantGreen(t, run(root, false))
		git(t, root, "switch", "-q", "main")
		writeFile(t, root, flPath, big+"\t850\n")
		commit(t, root)
		git(t, root, "update-ref", "refs/remotes/origin/main", "HEAD")
		git(t, root, "switch", "-q", "feature")
		git(t, root, "merge", "-q", "--no-edit", "main")
		wantRed(t, run(root, false), big, "860", "850")
	})
	brokenAtBase := func(t *testing.T, head string) report {
		root := fakeRepo(t, map[string]int{big: 870, "internal/x/a.go": 870})
		writeFile(t, root, flPath, big+"\t870\ninternal/x/a.go\t870\n")
		gitInit(t, root)
		writeFile(t, root, flPath, head)
		return run(root, false)
	}
	t.Run("broken at base", func(t *testing.T) {
		wantGreen(t, brokenAtBase(t, "internal/x/a.go\t870\n"+big+"\t870\n"), "merge-base", "排序")
	})
	t.Run("broken at base, raised", func(t *testing.T) {
		wantRed(t, brokenAtBase(t, "internal/x/a.go\t878\n"+big+"\t870\n"), "internal/x/a.go", "放寬")
	})
	t.Run("malformed", func(t *testing.T) {
		wantRed(t, run(bigRepo(t, 870, big+"\t870\ninternal/x/a.go\t870\n"), false), flPath, "第 2 行")
	})
}

func TestRunGuardLookupError(t *testing.T) {
	root := bigRepo(t, 870, big+"\t870\n")
	gitInit(t, root)
	blob := git(t, root, "rev-parse", "HEAD:"+flPath)
	if err := os.Remove(filepath.Join(root, ".git/objects", blob[:2], blob[2:])); err != nil {
		t.Fatal(err)
	}
	wantRed(t, runGuard(root, []rule{fileLines}, false, true), "merge-base")
}

// The caller's git settings must not reach the writes of these tests: here, a hook that refuses every commit.
func TestGitInitIgnoresInheritedConfig(t *testing.T) {
	hooks := t.TempDir()
	if err := os.WriteFile(filepath.Join(hooks, "pre-commit"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "core.hooksPath")
	t.Setenv("GIT_CONFIG_VALUE_0", hooks)
	gitInit(t, fakeRepo(t, nil))
}
