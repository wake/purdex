package git

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/execstat"
)

type wtFixture struct {
	main, clean, dirty, locked string
	cache                      *worktreeCache
}

func newWtFixture(t *testing.T) *wtFixture {
	t.Helper()
	main := newRepo(t)
	write(t, main, "README", "1\n")
	commitAll(t, main, "init")
	parent := filepath.Dir(main)
	f := &wtFixture{main: main, cache: &worktreeCache{}}
	f.clean, f.dirty, f.locked = filepath.Join(parent, "clean"), filepath.Join(parent, "dirty"), filepath.Join(parent, "locked")
	gone := filepath.Join(parent, "gone")
	for i, p := range []string{f.clean, f.dirty, f.locked, gone} {
		gitIn(t, main, "worktree", "add", "-q", "-b", "b"+string(rune('a'+i)), p)
	}
	gitIn(t, main, "worktree", "lock", f.locked)
	require.NoError(t, os.RemoveAll(gone))
	write(t, f.dirty, "README", "2\n")
	write(t, f.dirty, "new.txt", "n\n")
	// index ages: locked newest, then clean, dirty, main oldest
	now := time.Now()
	for p, ago := range map[string]time.Duration{f.locked: 30 * time.Minute, f.clean: time.Hour, f.dirty: 2 * time.Hour, f.main: 3 * time.Hour} {
		require.NoError(t, os.Chtimes(filepath.Join(gitIn2(t, p), "index"), now.Add(-ago), now.Add(-ago)))
	}
	return f
}

func gitIn2(t *testing.T, dir string) string { return gitIn(t, dir, "rev-parse", "--absolute-git-dir") }

func (f *wtFixture) open(t *testing.T, from string) *repo {
	t.Helper()
	rp, err := runner{}.openRepo(context.Background(), from)
	require.NoError(t, err)
	return rp
}

func (f *wtFixture) get(t *testing.T, rp *repo) []worktree {
	t.Helper()
	got, err := runner{}.worktrees(context.Background(), f.cache, rp)
	require.NoError(t, err)
	return got
}

func (f *wtFixture) list(t *testing.T, from string) []worktree { return f.get(t, f.open(t, from)) }

func paths(ws []worktree) (out []string) {
	for _, w := range ws {
		out = append(out, w.Path)
	}
	return
}

func gitForks() (n int64) {
	for _, s := range execstat.Tags() {
		if len(s.Name) > 4 && s.Name[:4] == "git." {
			n += s.Total
		}
	}
	return
}

func TestWorktrees_OrderLockedAndChanged(t *testing.T) {
	f := newWtFixture(t)
	got := f.list(t, f.main)
	assert.Equal(t, []string{f.main, f.locked, f.clean, f.dirty}, paths(got)) // current first, then the newest index; the deleted one is gone
	assert.True(t, got[0].Current)
	assert.True(t, got[1].Locked)
	assert.False(t, got[2].Locked)
	assert.Equal(t, "main", got[0].Branch)
	changed := map[string]int{}
	for _, w := range got {
		require.NotNil(t, w.Changed, w.Path)
		changed[w.Path] = *w.Changed
	}
	assert.Equal(t, map[string]int{f.main: 0, f.locked: 0, f.clean: 0, f.dirty: 2}, changed)
}

func TestWorktrees_CachedPerRepoAndCurrentIsTheAskers(t *testing.T) {
	f := newWtFixture(t)
	f.list(t, f.main)
	rp := f.open(t, f.dirty) // another worktree of the same repo
	before := gitForks()
	got := f.get(t, rp)
	assert.Equal(t, before, gitForks(), "the second answer must not start a git")
	assert.True(t, got[0].Current)
	assert.False(t, got[1].Current)
	assert.Equal(t, []string{f.dirty, f.locked, f.clean, f.main}, paths(got))
}

func TestWorktrees_ExpiresAfterThirtySeconds(t *testing.T) {
	f := newWtFixture(t)
	now := time.Now()
	f.cache.now = func() time.Time { return now }
	f.list(t, f.main)
	rp := f.open(t, f.main)
	now = now.Add(worktreeTTL - time.Second)
	before := gitForks()
	f.get(t, rp)
	assert.Equal(t, before, gitForks())
	now = now.Add(2 * time.Second)
	f.get(t, rp)
	assert.Greater(t, gitForks(), before)
}

func TestWorktrees_BudgetSpentLeavesTheRestNull(t *testing.T) {
	f := newWtFixture(t)
	now := time.Now()
	f.cache.now = func() time.Time { now = now.Add(2 * time.Second); return now } // every look at the clock costs 2 s of the 5 s budget
	got := f.list(t, f.main)
	require.Len(t, got, 4)
	assert.NotNil(t, got[0].Changed)
	assert.Nil(t, got[3].Changed)
}

func TestWorktrees_RenameCountsOnce(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a.txt", "1\n2\n3\n4\n5\n")
	commitAll(t, d, "x")
	gitIn(t, d, "mv", "a.txt", "b.txt")
	got, err := runner{}.worktrees(context.Background(), &worktreeCache{}, &repo{root: d, commonDir: filepath.Join(d, ".git")})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, 1, *got[0].Changed)
}
