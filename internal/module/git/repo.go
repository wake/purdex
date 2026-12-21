package git

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// repo is the repository a conversation works in: root is the working tree (a linked worktree is its own root), env the filter
// overrides every git of this repo carries.
type repo struct {
	root, commonDir string
	env             []string
}

// openRepo finds the repo of cwd (spec 3.1). A toplevel that is neither cwd nor above it (core.worktree) is not a repo.
func (r runner) openRepo(ctx context.Context, cwd string) (*repo, error) {
	if !filepath.IsAbs(cwd) {
		return nil, errNotRepo
	}
	realCwd, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, errNotRepo
	}
	out, err := r.run(ctx, "revparse", realCwd, nil, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")
	var ge *gitError
	if errors.As(err, &ge) {
		return nil, errNotRepo
	}
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(lines) != 2 {
		return nil, errNotRepo
	}
	root, err1 := filepath.EvalSymlinks(lines[0])
	common, err2 := filepath.EvalSymlinks(lines[1])
	if err1 != nil || err2 != nil {
		return nil, errNotRepo
	}
	if rel, err := filepath.Rel(root, realCwd); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return nil, errNotRepo
	}
	env, err := r.localFilterEnv(ctx, root)
	if err != nil {
		return nil, err
	}
	return &repo{root: root, commonDir: common, env: env}, nil
}
