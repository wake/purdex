package git

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// viewOf asks status, then reads the file's two sides the way the endpoint does.
func viewOf(t *testing.T, dir, scope, path string) (*FileView, error) {
	t.Helper()
	ctx := context.Background()
	r := runner{}
	rp, err := r.openRepo(ctx, dir)
	require.NoError(t, err)
	st, err := r.status(ctx, rp, scope)
	require.NoError(t, err)
	for _, f := range st.Files {
		if f.Path == path {
			return r.file(ctx, rp, st.Rev, *f)
		}
	}
	t.Fatalf("%s is not in the status", path)
	return nil, nil
}

func sides(t *testing.T, dir, path string) (string, string) {
	t.Helper()
	v, err := viewOf(t, dir, "uncommitted", path)
	require.NoError(t, err)
	require.Equal(t, "text", v.Kind)
	return *v.Original, *v.Modified
}

// conflictRepo has a merge conflict on name; HEAD's side of it is "main\n". "z" is another tracked file.
func conflictRepo(t *testing.T, name string) string {
	d := newRepo(t)
	write(t, d, name, "base\n")
	write(t, d, "z", "zzz\n")
	commitAll(t, d, "base")
	gitIn(t, d, "checkout", "-q", "-b", "side")
	write(t, d, name, "side\n")
	commitAll(t, d, "side")
	gitIn(t, d, "checkout", "-q", "main")
	write(t, d, name, "main\n")
	commitAll(t, d, "main")
	require.Error(t, mergeFails(d))
	return d
}

func TestFile_Sides(t *testing.T) {
	cases := []struct {
		name, path, orig, mod string
		setup                 func(t *testing.T, d string)
	}{
		{"modified", "a", "1\n", "2\n", func(t *testing.T, d string) { write(t, d, "a", "2\n") }},
		{"added", "b", "", "new\n", func(t *testing.T, d string) { write(t, d, "b", "new\n"); gitIn(t, d, "add", "b") }},
		{"deleted", "a", "1\n", "", func(t *testing.T, d string) { require.NoError(t, os.Remove(filepath.Join(d, "a"))) }},
		{"untracked", "u", "", "u\n", func(t *testing.T, d string) { write(t, d, "u", "u\n") }},
		{"renamed", "c", "1\n", "1\n", func(t *testing.T, d string) { gitIn(t, d, "mv", "a", "c") }},
		{"out of the index, still there", "a", "1\n", "1\n", func(t *testing.T, d string) { gitIn(t, d, "rm", "-q", "--cached", "a") }},
		{"conflict markers", "a", "main\n", "", func(t *testing.T, d string) {}},
		{"conflict, same as HEAD", "a", "main\n", "main\n", func(t *testing.T, d string) { write(t, d, "a", "main\n") }},
		{"conflict, pathspec-like name", "*", "main\n", "main\n", func(t *testing.T, d string) { write(t, d, "*", "main\n") }},
		{"conflict, :(top) name", ":(top)x", "main\n", "main\n", func(t *testing.T, d string) { write(t, d, ":(top)x", "main\n") }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var d string
			if strings.HasPrefix(c.name, "conflict") {
				d = conflictRepo(t, c.path)
			} else {
				d = newRepo(t)
				write(t, d, "a", "1\n")
				commitAll(t, d, "x")
			}
			c.setup(t, d)
			o, m := sides(t, d, c.path)
			assert.Equal(t, c.orig, o)
			if c.mod != "" || !strings.HasSuffix(c.name, "markers") {
				assert.Equal(t, c.mod, m)
			} else {
				assert.Contains(t, m, "<<<<<<<")
			}
		})
	}
}

func TestFile_FromASubdirectory(t *testing.T) {
	d := newRepo(t)
	write(t, d, "sub/a", "1\n")
	commitAll(t, d, "x")
	write(t, d, "sub/a", "2\n")
	o, m := sides(t, filepath.Join(d, "sub"), "sub/a")
	assert.Equal(t, [2]string{"1\n", "2\n"}, [2]string{o, m})
}

func TestFile_Symlinks(t *testing.T) {
	d := newRepo(t)
	require.NoError(t, os.Symlink("t1", filepath.Join(d, "l")))
	write(t, d, "a", "1\n")
	write(t, d, "dir/f", "inner\n")
	commitAll(t, d, "x")
	require.NoError(t, os.Remove(filepath.Join(d, "l")))
	require.NoError(t, os.Symlink("t2", filepath.Join(d, "l")))
	o, m := sides(t, d, "l")
	assert.Equal(t, [2]string{"t1", "t2"}, [2]string{o, m})

	require.NoError(t, os.Remove(filepath.Join(d, "a")))
	require.NoError(t, os.Symlink("elsewhere", filepath.Join(d, "a")))
	o, m = sides(t, d, "a")
	assert.Equal(t, [2]string{"1\n", "elsewhere"}, [2]string{o, m})

	// the directory above a file becomes a link after the status: nothing behind it is read
	for _, target := range []string{".git", t.TempDir()} {
		t.Run(filepath.Base(target), func(t *testing.T) {
			if !filepath.IsAbs(target) {
				target = filepath.Join(d, target)
			}
			write(t, target, "f", "SECRET\n")
			require.NoError(t, os.RemoveAll(filepath.Join(d, "dir")))
			require.NoError(t, os.Symlink(target, filepath.Join(d, "dir")))
			defer os.Remove(filepath.Join(d, "dir"))
			data, big, err := readWorktree(d, "dir/f")
			require.NoError(t, err)
			assert.Empty(t, data)
			assert.False(t, big)
		})
	}
}

func TestFile_AFifoIsEmptyAndDoesNotBlock(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	require.NoError(t, os.Remove(filepath.Join(d, "a")))
	require.NoError(t, syscall.Mkfifo(filepath.Join(d, "a"), 0o644))
	done := make(chan struct{})
	go func() {
		defer close(done)
		data, _, err := readWorktree(d, "a")
		assert.NoError(t, err)
		assert.Empty(t, data)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("reading a fifo blocked")
	}
}

func TestFile_Kinds(t *testing.T) {
	big := strings.Repeat("x", maxSide)
	cases := []struct {
		name, old, new, kind string
	}{
		{"exactly 2 MiB", "1\n", big, "text"},
		{"one byte over (modified)", "1\n", big + "x", "too_large"},
		{"one byte over (original)", big + "x", "1\n", "too_large"},
		{"NUL", "1\n", "a\x00b", "binary"},
		{"NUL after the probe", "1\n", strings.Repeat("a", binaryProbe) + "\x00", "text"},
		{"not UTF-8", "1\n", "\xff\xfe", "binary"},
		{"binary original", "\x00", "1\n", "binary"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d := newRepo(t)
			write(t, d, "a", c.old)
			commitAll(t, d, "x")
			write(t, d, "a", c.new)
			v, err := viewOf(t, d, "uncommitted", "a")
			require.NoError(t, err)
			assert.Equal(t, c.kind, v.Kind)
			assert.Equal(t, c.kind == "text", v.Original != nil && v.Modified != nil)
		})
	}
	v, err := runner{}.file(context.Background(), &repo{root: t.TempDir()}, "x", file{Path: "s", Status: "modified", newMode: submodule})
	require.NoError(t, err)
	assert.Equal(t, "submodule", v.Kind)
	assert.Nil(t, v.Original)
}

func TestFile_UnreadableIsAnErrorNotEmpty(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads anything")
	}
	d := newRepo(t)
	write(t, d, "a", "1\n")
	write(t, d, "dir/f", "1\n")
	for _, p := range []string{"a", "dir"} {
		p := filepath.Join(d, p)
		require.NoError(t, os.Chmod(p, 0))
		t.Cleanup(func() { os.Chmod(p, 0o755) })
	}
	for _, p := range []string{"a", "dir/f"} {
		_, _, err := readWorktree(d, p)
		assert.Error(t, err, p)
	}
}

// Editors and agents save by renaming a new file over the old one; a read that meets that is stale, never "the file is empty".
func TestReadWorktree_AFileReplacedMeanwhileIsNeverEmpty(t *testing.T) {
	d := t.TempDir()
	write(t, d, "a", "x\n")
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				os.WriteFile(filepath.Join(d, "tmp"), []byte("x\n"), 0o644)
				os.Rename(filepath.Join(d, "tmp"), filepath.Join(d, "a"))
			}
		}
	}()
	defer func() { close(stop); <-done }()
	for end := time.Now().Add(500 * time.Millisecond); time.Now().Before(end); {
		data, _, err := readWorktree(d, "a")
		if err != nil {
			require.ErrorIs(t, err, errStaleRev)
			continue
		}
		require.Equal(t, "x\n", string(data))
	}
}

// What was seen and is gone when it is opened is being replaced: stale, not "not there".
func TestOpenSeen_GoneOrSwappedIsStale(t *testing.T) {
	d := t.TempDir()
	write(t, d, "a", "x\n")
	write(t, d, "b", "x\n")
	write(t, d, "dir/f", "x\n")
	write(t, d, "dir2/f", "x\n")
	rt, err := os.OpenRoot(d)
	require.NoError(t, err)
	defer rt.Close()
	a, err := rt.Lstat("a")
	require.NoError(t, err)
	dir, err := rt.Lstat("dir")
	require.NoError(t, err)

	_, err = openSeenFile(rt, "b", a)
	assert.ErrorIs(t, err, errStaleRev, "another file")
	_, err = openSeenDir(rt, "dir2", dir)
	assert.ErrorIs(t, err, errStaleRev, "another directory")
	require.NoError(t, os.RemoveAll(filepath.Join(d, "a")))
	require.NoError(t, os.RemoveAll(filepath.Join(d, "dir")))
	_, err = openSeenFile(rt, "a", a)
	assert.ErrorIs(t, err, errStaleRev, "file gone")
	_, err = openSeenDir(rt, "dir", dir)
	assert.ErrorIs(t, err, errStaleRev, "directory gone")
	require.NoError(t, syscall.Mkfifo(filepath.Join(d, "a"), 0o644))
	_, err = openSeenFile(rt, "a", a)
	assert.ErrorIs(t, err, errStaleRev, "a pipe now")
}
