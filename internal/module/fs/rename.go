package fs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

var errIntoSelf = errors.New("a folder cannot be moved into itself")

// renameNoReplace moves from to to and never replaces an existing target; a symlink is moved itself.
func (m *FsModule) renameNoReplace(from, to string) error {
	if from == to {
		_, err := os.Lstat(from)
		return err
	}
	if fi, err := os.Lstat(from); err == nil && fi.IsDir() && strings.HasPrefix(lockKey(to), lockKey(from)+string(filepath.Separator)) {
		return errIntoSelf // the kernel answers EINVAL, which would read as "unsupported"
	}
	defer m.lockPaths(from, to)()
	return m.moveNoReplace(from, to)
}

// lockPaths takes both path locks in string order (once when equal) so opposite renames cannot wait on each other.
func (m *FsModule) lockPaths(a, b string) (unlock func()) {
	a, b = lockKey(a), lockKey(b)
	if a > b {
		a, b = b, a
	}
	ua := m.locks.lock(a)
	if a == b {
		return ua
	}
	ub := m.locks.lock(b)
	return func() { ub(); ua() }
}

// lockKey resolves the directory only, so it matches the key a write takes; the last element may be the link being renamed.
func lockKey(p string) string {
	if d, err := filepath.EvalSymlinks(filepath.Dir(p)); err == nil {
		return filepath.Join(d, filepath.Base(p))
	}
	return p
}
