package git

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOpenRepo(t *testing.T) {
	ctx := context.Background()
	main := newRepo(t)
	write(t, main, "a.txt", "a\n")
	write(t, main, "sub/b.txt", "b\n")
	commitAll(t, main, "init")
	linked := filepath.Join(filepath.Dir(main), "linked wt 中文")
	gitIn(t, main, "worktree", "add", "-q", "-b", "other", linked)
	spaced := filepath.Join(filepath.Dir(main), "sp ace 中文")
	require.NoError(t, os.MkdirAll(spaced, 0o755))
	gitIn(t, spaced, "init", "-q")
	outside := t.TempDir()
	evil := newRepo(t)
	write(t, evil, "a", "a")
	commitAll(t, evil, "init")
	gitIn(t, evil, "config", "core.worktree", outside)

	cases := []struct {
		name, cwd, root string
		err             error
	}{
		{"root", main, main, nil},
		{"subdirectory", filepath.Join(main, "sub"), main, nil},
		{"linked worktree is its own root", linked, linked, nil},
		{"path with space and CJK", spaced, spaced, nil},
		{"not a repo", t.TempDir(), "", errNotRepo},
		{"missing cwd", filepath.Join(main, "nope"), "", errNotRepo},
		{"relative cwd", "sub", "", errNotRepo},
		{"core.worktree outside", evil, "", errNotRepo},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := runner{}.openRepo(ctx, c.cwd)
			if c.err != nil {
				assert.ErrorIs(t, err, c.err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, c.root, got.root)
			common, _ := filepath.EvalSymlinks(filepath.Join(c.root, ".git"))
			if c.root == linked {
				common = filepath.Join(main, ".git")
			}
			assert.Equal(t, common, got.commonDir)
		})
	}
}

func TestOpenRepo_IgnoresInheritedGitVariables(t *testing.T) {
	dir := newRepo(t)
	t.Setenv("GIT_DIR", filepath.Join(t.TempDir(), "elsewhere"))
	t.Setenv("GIT_INDEX_FILE", filepath.Join(t.TempDir(), "idx"))
	got, err := runner{}.openRepo(context.Background(), dir)
	require.NoError(t, err)
	assert.Equal(t, dir, got.root)
}

// fakeGit is an executable that stands in for git.
func fakeGit(t *testing.T, body string) runner {
	t.Helper()
	p := filepath.Join(t.TempDir(), "git")
	require.NoError(t, os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755))
	return runner{git: p}
}

func TestRun_OutputLimitTimeoutAndMissingGit(t *testing.T) {
	out, err := fakeGit(t, "yes").run(context.Background(), "x", t.TempDir(), nil)
	assert.ErrorIs(t, err, errOutputLimit)
	assert.Len(t, out, maxOutput)

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = fakeGit(t, "exec sleep 5").run(ctx, "x", t.TempDir(), nil)
	assert.ErrorIs(t, err, errTimeout)
	assert.Less(t, time.Since(start), 3*time.Second)

	_, err = runner{git: filepath.Join(t.TempDir(), "absent")}.run(context.Background(), "x", t.TempDir(), nil)
	assert.ErrorIs(t, err, errNoGit)

	_, err = fakeGit(t, "echo secret-detail >&2; exit 3").run(context.Background(), "x", t.TempDir(), nil)
	var ge *gitError
	require.ErrorAs(t, err, &ge)
	assert.Equal(t, 3, ge.exit)
	assert.NotContains(t, err.Error(), "secret-detail")
}

// A repo's own configuration must not be able to run a command through any git this module starts (spec 3.5).
func TestRun_RepoConfigNeverRunsACommand(t *testing.T) {
	dir := newRepo(t)
	sent := t.TempDir()
	touch := func(n string) string { return "touch " + filepath.Join(sent, n) }
	write(t, dir, ".gitattributes", "*.a filter=evil\n*.b filter=a.b\n*.x diff=x\n")
	for _, f := range []string{"f.a", "f.b", "f.x"} {
		write(t, dir, f, "1\n")
	}
	commitAll(t, dir, "init")
	for _, f := range []string{"f.a", "f.b", "f.x"} {
		write(t, dir, f, "2\n")
	}
	for k, v := range map[string]string{
		"filter.evil.clean": touch("clean"), "filter.a.b.process": touch("process"), "filter.a.b.clean": touch("clean2"),
		"core.fsmonitor": touch("fsmonitor"), "diff.external": touch("external"), "diff.x.textconv": touch("textconv"),
	} {
		gitIn(t, dir, "config", k, v)
	}
	r := runner{}
	ctx := context.Background()
	rp, err := r.openRepo(ctx, dir)
	require.NoError(t, err)
	assert.NotEmpty(t, rp.env)
	for _, args := range [][]string{
		append(append([]string{}, diffFixed...), "--raw", "--numstat", "-z", "HEAD"),
		{"ls-files", "--others", "--exclude-standard", "-z"},
		append(append([]string{}, statusFixed...), "--porcelain=v1", "-z"),
		{"cat-file", "blob", "HEAD:f.a"},
		{"ls-tree", "-z", "HEAD", "--", "f.a"},
	} {
		_, err := r.run(ctx, "t", dir, rp.env, args...)
		require.NoError(t, err, args)
	}
	left, _ := os.ReadDir(sent)
	assert.Empty(t, left, "a command of the repo's configuration ran")

	// the control: without the overrides the same filters do run, so the test above can fail
	r.run(ctx, "t", dir, nil, append(append([]string{}, diffFixed...), "--raw", "-z", "HEAD")...) // the process filter may fail git; only the sentinels matter
	left, _ = os.ReadDir(sent)
	assert.NotEmpty(t, left)
}

func TestRun_GlobalFilterStillRuns(t *testing.T) {
	sent := filepath.Join(t.TempDir(), "sent")
	global := filepath.Join(t.TempDir(), "gitconfig")
	require.NoError(t, os.WriteFile(global, []byte("[filter \"glob\"]\n\tclean = touch "+sent+"\n"), 0o644))
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	dir := newRepo(t)
	write(t, dir, ".gitattributes", "*.g filter=glob\n")
	write(t, dir, "f.g", "1\n")
	commitAll(t, dir, "init")
	write(t, dir, "f.g", "2\n")
	r := runner{}
	rp, err := r.openRepo(context.Background(), dir)
	require.NoError(t, err)
	assert.Empty(t, rp.env)
	_, err = r.run(context.Background(), "t", dir, rp.env, append(append([]string{}, diffFixed...), "--raw", "-z", "HEAD")...)
	require.NoError(t, err)
	assert.FileExists(t, sent)
}
