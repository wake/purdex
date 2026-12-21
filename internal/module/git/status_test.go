package git

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func statusOf(t *testing.T, dir, scope string) (*Status, error) {
	t.Helper()
	ctx := context.Background()
	rp, err := runner{}.openRepo(ctx, dir)
	require.NoError(t, err)
	return runner{}.status(ctx, rp, scope)
}

// rows renders a status as path -> "status:+added-removed" (binary / null where the counts are not numbers).
func rows(st *Status) map[string]string {
	m := map[string]string{}
	for _, f := range st.Files {
		c := "null"
		switch {
		case f.Binary:
			c = "binary"
		case f.Added != nil:
			c = fmt.Sprintf("+%d-%d", *f.Added, *f.Removed)
		}
		m[f.Path] = f.Status + ":" + c
		if f.OldPath != "" {
			m[f.Path] += " from " + f.OldPath
		}
	}
	return m
}

func mustStatus(t *testing.T, dir, scope string) *Status {
	t.Helper()
	st, err := statusOf(t, dir, scope)
	require.NoError(t, err)
	return st
}

func TestStatus_Uncommitted(t *testing.T) {
	d := newRepo(t)
	files := map[string]string{
		"mod.txt": "a\nb\nc\n", "del.txt": "x\n", "ren.txt": "1\n2\n3\n4\n5\n6\n7\n8\n", "bin.dat": "\x00\x01\x02",
		"typ.txt": "t\n", "中文.txt": "舊\n", "staged.txt": "s1\n", "ign.txt": "i\n",
	}
	for n, c := range files {
		write(t, d, n, c)
	}
	commitAll(t, d, "base")
	write(t, d, "mod.txt", "a\nB\nc\nd\n")
	require.NoError(t, os.Remove(filepath.Join(d, "del.txt")))
	gitIn(t, d, "mv", "ren.txt", "ren2.txt")
	write(t, d, "ren2.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n")
	write(t, d, "bin.dat", "\x00\x01\x03")
	require.NoError(t, os.Remove(filepath.Join(d, "typ.txt")))
	require.NoError(t, os.Symlink("mod.txt", filepath.Join(d, "typ.txt")))
	write(t, d, "中文.txt", "新\n")
	write(t, d, "staged.txt", "s1\ns2\n")
	gitIn(t, d, "add", "staged.txt")
	write(t, d, "staged.txt", "s1\ns2\ns3\n")
	write(t, d, "new-staged.txt", "n\n")
	gitIn(t, d, "add", "new-staged.txt")
	write(t, d, "u.txt", "1\n2")
	write(t, d, "empty.txt", "")
	write(t, d, "a\nb.txt", "x\n")
	write(t, d, "u-bin.dat", "a\x00b")
	write(t, d, ".gitignore", "ignored.txt\n")
	write(t, d, "ignored.txt", "z\n")
	write(t, d, "emb/f", "f")
	gitIn(t, filepath.Join(d, "emb"), "init", "-q")
	gitIn(t, filepath.Join(d, "emb"), "add", "f")
	gitIn(t, filepath.Join(d, "emb"), "commit", "-q", "-m", "x")
	require.NoError(t, os.Symlink("u.txt", filepath.Join(d, "link-u")))

	want := map[string]string{
		"mod.txt": "modified:+2-1", "del.txt": "deleted:+0-1", "ren2.txt": "renamed:+1-0 from ren.txt", "bin.dat": "modified:binary",
		"typ.txt": "modified:+1-1", "中文.txt": "modified:+1-1", "staged.txt": "modified:+2-0", "new-staged.txt": "added:+1-0",
		"u.txt": "untracked:+2-0", "empty.txt": "untracked:+0-0", "a\nb.txt": "untracked:+1-0", "u-bin.dat": "untracked:binary",
		".gitignore": "untracked:+1-0", "link-u": "untracked:+1-0",
	}
	st := mustStatus(t, d, "uncommitted")
	assert.Equal(t, want, rows(st))
	assert.Equal(t, "main", st.Branch)
	assert.Equal(t, gitIn(t, d, "rev-parse", "HEAD"), st.Rev)
	assert.Equal(t, "main", st.Base)
	assert.False(t, st.Truncated)

	// a user's diff preferences change nothing
	for _, kv := range [][2]string{{"diff.relative", "true"}, {"diff.noprefix", "true"}, {"diff.mnemonicPrefix", "true"}} {
		gitIn(t, d, "config", kv[0], kv[1])
	}
	st2, err := runner{}.status(context.Background(), &repo{root: d, commonDir: filepath.Join(d, ".git")}, "uncommitted")
	require.NoError(t, err)
	assert.Equal(t, want, rows(st2))
}

func TestStatus_DoesNotTouchTheIndex(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "base")
	write(t, d, "a", "2\n")
	idx := filepath.Join(d, ".git", "index")
	before, _ := os.ReadFile(idx)
	bi, _ := os.Stat(idx)
	mustStatus(t, d, "uncommitted")
	after, _ := os.ReadFile(idx)
	ai, _ := os.Stat(idx)
	assert.Equal(t, before, after)
	assert.Equal(t, bi.ModTime(), ai.ModTime())
}

func TestStatus_Conflict(t *testing.T) {
	d := newRepo(t)
	write(t, d, "c.txt", "1\n")
	commitAll(t, d, "base")
	gitIn(t, d, "checkout", "-q", "-b", "side")
	write(t, d, "c.txt", "side\n")
	commitAll(t, d, "side")
	gitIn(t, d, "checkout", "-q", "main")
	write(t, d, "c.txt", "main\n")
	commitAll(t, d, "main")
	require.Error(t, mergeFails(d))
	st := mustStatus(t, d, "uncommitted")
	require.Len(t, st.Files, 1)
	assert.Equal(t, "conflicted", st.Files[0].Status)
	assert.Equal(t, "c.txt", st.Files[0].Path)
}

func TestStatus_UnbornAndDetached(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	gitIn(t, d, "add", "a")
	st := mustStatus(t, d, "uncommitted")
	assert.Equal(t, map[string]string{"a": "added:+1-0"}, rows(st))
	assert.Equal(t, "main", st.Branch)
	assert.NotEmpty(t, st.Rev)
	_, err := statusOf(t, d, "base")
	assert.ErrorIs(t, err, errNoBase)

	gitIn(t, d, "commit", "-q", "-m", "x")
	gitIn(t, d, "checkout", "-q", "--detach")
	assert.Equal(t, "", mustStatus(t, d, "uncommitted").Branch)
}

func TestStatus_BaseScope(t *testing.T) {
	d := newRepo(t)
	write(t, d, "shared", "1\n")
	commitAll(t, d, "base")
	gitIn(t, d, "checkout", "-q", "-b", "feat")
	write(t, d, "one.txt", "1\n")
	commitAll(t, d, "one")
	write(t, d, "two.txt", "1\n2\n")
	commitAll(t, d, "two")
	gitIn(t, d, "checkout", "-q", "main")
	write(t, d, "only-on-main", "m\n")
	commitAll(t, d, "main moves on")
	gitIn(t, d, "checkout", "-q", "feat")
	write(t, d, "shared", "1\nmore\n") // uncommitted

	st := mustStatus(t, d, "base")
	assert.Equal(t, map[string]string{"one.txt": "added:+1-0", "two.txt": "added:+2-0", "shared": "modified:+1-0"}, rows(st))
	assert.Equal(t, "main", st.Base)
	assert.Equal(t, gitIn(t, d, "merge-base", "HEAD", "main"), st.Rev)
}

func TestResolveBase(t *testing.T) {
	cases := []struct {
		name, initial string
		setup         func(t *testing.T, d string)
		want          string
	}{
		{"origin/HEAD wins", "work", func(t *testing.T, d string) {
			for _, r := range []string{"refs/remotes/origin/dev", "refs/remotes/origin/main", "refs/heads/main"} {
				gitIn(t, d, "update-ref", r, "HEAD")
			}
			gitIn(t, d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev")
		}, "origin/dev"},
		{"origin/main over local main", "work", func(t *testing.T, d string) {
			gitIn(t, d, "update-ref", "refs/remotes/origin/main", "HEAD")
			gitIn(t, d, "update-ref", "refs/heads/main", "HEAD")
		}, "origin/main"},
		{"only origin/master", "work", func(t *testing.T, d string) { gitIn(t, d, "update-ref", "refs/remotes/origin/master", "HEAD") }, "origin/master"},
		{"only local main", "main", func(*testing.T, string) {}, "main"},
		{"only local master", "master", func(*testing.T, string) {}, "master"},
		{"none", "work", func(*testing.T, string) {}, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d, err := filepath.EvalSymlinks(t.TempDir())
			require.NoError(t, err)
			gitIn(t, d, "init", "-q", "-b", c.initial)
			write(t, d, "a", "1\n")
			commitAll(t, d, "x")
			c.setup(t, d)
			rp, err := runner{}.openRepo(context.Background(), d)
			require.NoError(t, err)
			oid, name, err := runner{}.resolveBase(context.Background(), rp)
			if c.want == "" {
				assert.ErrorIs(t, err, errNoBase)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, c.want, name)
			assert.Equal(t, gitIn(t, d, "rev-parse", "HEAD"), oid)
		})
	}
}

func TestStatus_NoCommonAncestorIsNoBase(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	gitIn(t, d, "checkout", "-q", "--orphan", "other")
	write(t, d, "b", "1\n")
	commitAll(t, d, "y")
	_, err := statusOf(t, d, "base")
	assert.ErrorIs(t, err, errNoBase)
}

func TestStatus_CapsAtAThousandFiles(t *testing.T) {
	d := newRepo(t)
	for i := range maxFiles + 1 {
		write(t, d, fmt.Sprintf("f%04d", i), "x\n")
	}
	st := mustStatus(t, d, "uncommitted")
	assert.Len(t, st.Files, maxFiles)
	assert.True(t, st.Truncated)
}

func TestParseDiff_CutAnywhereKeepsOnlyCompleteRecords(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a.txt", "1\n2\n3\n4\n5\n")
	write(t, d, "b.txt", "x\n")
	commitAll(t, d, "base")
	gitIn(t, d, "mv", "a.txt", "c.txt")
	write(t, d, "c.txt", "1\n2\n3\n4\n5\n6\n")
	write(t, d, "b.txt", "y\n")
	rp, _ := runner{}.openRepo(context.Background(), d)
	out, err := runner{}.run(context.Background(), "t", d, rp.env, append(append([]string{}, diffFixed...), "--raw", "--numstat", "-z", "-M", "--no-abbrev", "HEAD")...)
	require.NoError(t, err)
	require.Len(t, parseDiff(out), 2)
	for i := range out {
		for _, f := range parseDiff(out[:i]) {
			assert.NotEmpty(t, f.Status, strings.ReplaceAll(string(out[:i]), "\x00", "|"))
		}
	}
}

// A path taken out of the index but still in the tree is "deleted" to git diff and "untracked" to ls-files: one row, not two.
func TestStatus_RemovedFromIndexIsOneRow(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	gitIn(t, d, "rm", "-q", "--cached", "a")
	write(t, d, "a", "1\n2\n")
	st := mustStatus(t, d, "uncommitted")
	require.Len(t, st.Files, 1)
	assert.Equal(t, "modified", st.Files[0].Status)
	assert.Nil(t, st.Files[0].Added, "the counts of the deletion are not the file's")
}

func TestStatus_ConflictInAPathWithANewline(t *testing.T) {
	d, name := newRepo(t), "a\nb"
	write(t, d, name, "0\n")
	commitAll(t, d, "base")
	gitIn(t, d, "checkout", "-q", "-b", "side")
	write(t, d, name, "side\n")
	commitAll(t, d, "side")
	gitIn(t, d, "checkout", "-q", "main")
	write(t, d, name, "main\n")
	commitAll(t, d, "main")
	require.Error(t, mergeFails(d))
	st := mustStatus(t, d, "uncommitted")
	require.Len(t, st.Files, 1)
	assert.Equal(t, "conflicted", st.Files[0].Status)
}

func TestCompleteRecords_DropsACutTail(t *testing.T) {
	assert.Equal(t, []string{"a", "b", ""}, completeRecords([]byte("a\x00b\x00half")))
	assert.Equal(t, []string{"a", ""}, completeRecords([]byte("a\x00")))
	assert.Equal(t, []string{""}, completeRecords([]byte("half")))
}

// The budget is of bytes really read, across files; a request past its deadline stops counting.
func TestCountUntracked_BudgetAndDeadline(t *testing.T) {
	d := t.TempDir()
	files := make([]*file, 18)
	for i := range files {
		files[i] = &file{Path: fmt.Sprintf("f%02d", i), Status: "untracked"}
		write(t, d, files[i].Path, strings.Repeat("x", maxUntrackedOne))
	}
	countUntracked(context.Background(), d, files)
	assert.NotNil(t, files[15].Added)
	assert.Nil(t, files[16].Added, "over the 16 MiB total")

	gone, cancel := context.WithCancel(context.Background())
	cancel()
	late := []*file{{Path: "f00", Status: "untracked"}}
	countUntracked(gone, d, late)
	assert.Nil(t, late[0].Added)
}

func TestReadCapped(t *testing.T) {
	d := t.TempDir()
	write(t, d, "f", "12345")
	require.NoError(t, syscall.Mkfifo(filepath.Join(d, "pipe"), 0o644))
	rt, err := os.OpenRoot(d)
	require.NoError(t, err)
	defer rt.Close()
	data, ok := readCapped(rt, "f", 5)
	assert.True(t, ok)
	assert.Equal(t, "12345", string(data))
	_, ok = readCapped(rt, "f", 4)
	assert.False(t, ok)
	_, ok = readCapped(rt, "pipe", 5)
	assert.False(t, ok, "a pipe is not a file, and opening it does not block")
}

func TestStatus_UncommittedCarriesBaseName(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, d string)
		want  string
	}{
		{"origin/main", func(t *testing.T, d string) { gitIn(t, d, "update-ref", "refs/remotes/origin/main", "HEAD") }, "origin/main"},
		{"only local main", func(*testing.T, string) {}, "main"},
		{"no candidate: omitted, not an error", func(t *testing.T, d string) { gitIn(t, d, "branch", "-m", "work") }, ""},
		{"no common ancestor: still named", func(t *testing.T, d string) {
			gitIn(t, d, "checkout", "-q", "--orphan", "other")
			write(t, d, "b", "1\n")
			commitAll(t, d, "y")
		}, "main"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d := newRepo(t)
			write(t, d, "a", "1\n")
			commitAll(t, d, "x")
			c.setup(t, d)
			assert.Equal(t, c.want, mustStatus(t, d, "uncommitted").Base)
		})
	}
}

func TestStatus_UnbornCarriesNoBase(t *testing.T) {
	assert.Empty(t, mustStatus(t, newRepo(t), "uncommitted").Base)
}
