package git

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	worktreeTTL    = 30 * time.Second
	worktreeBudget = 5 * time.Second
)

// worktree is one entry of the worktrees response; Changed is null when it is not known.
type worktree struct {
	Path    string `json:"path"`
	Branch  string `json:"branch"`
	Current bool   `json:"current"`
	Locked  bool   `json:"locked"`
	Changed *int   `json:"changed"`
}

type wtInfo struct {
	worktree
	real  string
	mtime time.Time // of the worktree's own index file; zero when unreadable
}

type wtEntry struct {
	at    time.Time
	infos []wtInfo
}

// worktreeCache lists the worktrees of a repo and how many files each has changed (spec 3.4). The key is the common dir, so every
// worktree of a repo shares one answer; current is worked out for the asker.
type worktreeCache struct {
	mu     sync.Mutex
	m      map[string]wtEntry
	now    func() time.Time // tests inject
	budget time.Duration
}

func (c *worktreeCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *worktreeCache) limit() time.Duration {
	if c.budget > 0 {
		return c.budget
	}
	return worktreeBudget
}

func (r runner) worktrees(ctx context.Context, c *worktreeCache, rp *repo) ([]worktree, error) {
	c.mu.Lock()
	e, ok := c.m[rp.commonDir]
	c.mu.Unlock()
	if !ok || c.clock().Sub(e.at) >= worktreeTTL {
		infos, err := r.listWorktrees(ctx, c, rp)
		if err != nil {
			return nil, err
		}
		e = wtEntry{at: c.clock(), infos: infos}
		c.mu.Lock()
		if c.m == nil {
			c.m = map[string]wtEntry{}
		}
		for k, old := range c.m {
			if e.at.Sub(old.at) >= worktreeTTL {
				delete(c.m, k)
			}
		}
		c.m[rp.commonDir] = e
		c.mu.Unlock()
	}
	infos := append([]wtInfo(nil), e.infos...)
	for i := range infos {
		infos[i].Current = infos[i].real == rp.root
	}
	sort.SliceStable(infos, func(i, j int) bool {
		a, b := infos[i], infos[j]
		if a.Current != b.Current {
			return a.Current
		}
		return a.mtime.After(b.mtime)
	})
	out := make([]worktree, len(infos))
	for i, in := range infos {
		out[i] = in.worktree
	}
	return out, nil
}

// listWorktrees runs `worktree list` and then one `status` per worktree, the asker's first and the rest by index age, one at a time
// until the budget is spent; the ones left are null.
func (r runner) listWorktrees(ctx context.Context, c *worktreeCache, rp *repo) ([]wtInfo, error) {
	out, err := r.run(ctx, "worktrees", rp.root, rp.env, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	var infos []wtInfo
	var cur *wtInfo
	var skip bool
	flush := func() {
		if cur != nil && !skip {
			infos = append(infos, *cur)
		}
		cur, skip = nil, false
	}
	for _, t := range strings.Split(string(out), "\x00") {
		key, val, _ := strings.Cut(t, " ")
		switch key {
		case "worktree":
			flush()
			cur = &wtInfo{worktree: worktree{Path: val}}
			if real, err := filepath.EvalSymlinks(val); err == nil {
				cur.real, cur.mtime = real, indexMtime(real)
			} else {
				skip = true // the directory is gone
			}
		case "branch":
			cur.Branch = strings.TrimPrefix(val, "refs/heads/")
		case "locked":
			cur.Locked = true
		case "bare", "prunable":
			skip = true
		}
	}
	flush()
	sort.SliceStable(infos, func(i, j int) bool {
		if a, b := infos[i].real == rp.root, infos[j].real == rp.root; a != b {
			return a
		}
		return infos[i].mtime.After(infos[j].mtime)
	})
	deadline := c.clock().Add(c.limit())
	bctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	for i := range infos {
		if !c.clock().Before(deadline) || bctx.Err() != nil {
			break
		}
		infos[i].Changed = r.changedCount(bctx, infos[i].real)
	}
	return infos, nil
}

// changedCount is the number of files `git status` lists in dir, nil when it could not tell.
func (r runner) changedCount(ctx context.Context, dir string) *int {
	env, err := r.localFilterEnv(ctx, dir)
	if err != nil {
		return nil
	}
	out, err := r.run(ctx, "wtstatus", dir, env, append(append([]string{}, statusFixed...), "--porcelain=v1", "-z", "--untracked-files=normal")...)
	if err != nil {
		return nil
	}
	n := 0
	toks := strings.Split(string(out), "\x00")
	for i := 0; i < len(toks); i++ {
		if len(toks[i]) < 4 {
			continue
		}
		n++
		if x, y := toks[i][0], toks[i][1]; x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			i++ // the original path of a rename
		}
	}
	return &n
}

// indexMtime is the modification time of the worktree's own index file; zero when it cannot be read.
func indexMtime(dir string) time.Time {
	gitdir := filepath.Join(dir, ".git")
	if b, err := os.ReadFile(gitdir); err == nil { // a linked worktree: ".git" is a file "gitdir: <path>"
		if p, ok := strings.CutPrefix(strings.TrimSpace(string(b)), "gitdir: "); ok {
			gitdir = p
		}
	}
	fi, err := os.Stat(filepath.Join(gitdir, "index"))
	if err != nil {
		return time.Time{}
	}
	return fi.ModTime()
}
