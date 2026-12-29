package archguard

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

const mainRef = "refs/remotes/origin/main" // whole: a local branch or tag may be called origin/main

// gitCmd runs git on the repository at root. Of the GIT_ variables only the configuration is kept: the others can point it at another one.
func gitCmd(root string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-C", root}, args...)...)
	cmd.Env = slices.DeleteFunc(os.Environ(), func(kv string) bool {
		return strings.HasPrefix(kv, "GIT_") && !strings.HasPrefix(kv, "GIT_CONFIG")
	})
	out, err := cmd.Output()
	if err != nil {
		var stderr []byte
		if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
			stderr = bytes.TrimSpace(exit.Stderr)
		}
		return nil, fmt.Errorf("git %s: %w %s", strings.Join(args, " "), err, stderr)
	}
	return out, nil
}

// baseLookup reads a rule's baseline at the merge-base.
type baseLookup func(ruleName string) (data []byte, exists bool, err error)

func failedLookup(err error) baseLookup {
	return func(string) ([]byte, bool, error) { return nil, false, err }
}

// mergeBaseLookup returns a non-empty skip when there is nothing to compare with. Every other git failure comes out of lookup.
func mergeBaseLookup(root string) (lookup baseLookup, skip string) {
	// Lstat first: git would search upwards and find an unrelated repository.
	if _, err := os.Lstat(filepath.Join(root, ".git")); errors.Is(err, fs.ErrNotExist) {
		return nil, "掃描根目錄沒有 .git"
	} else if err != nil {
		return failedLookup(err), ""
	}
	if _, err := gitCmd(root, "show-ref", "--verify", "--quiet", mainRef); err != nil {
		if exit := (*exec.ExitError)(nil); errors.As(err, &exit) && exit.ExitCode() == 1 {
			return nil, "沒有 origin/main"
		}
		return failedLookup(err), ""
	}
	out, err := gitCmd(root, "merge-base", "HEAD", mainRef)
	if err != nil {
		return failedLookup(err), ""
	}
	sha := strings.TrimSpace(string(out))
	return func(ruleName string) ([]byte, bool, error) {
		p := baselinePath(ruleName)
		listed, err := gitCmd(root, "ls-tree", "--name-only", sha, "--", p)
		if err != nil || len(listed) == 0 {
			return nil, false, err
		}
		data, err := gitCmd(root, "show", sha+":"+p)
		return data, err == nil, err
	}, ""
}
