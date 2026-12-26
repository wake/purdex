//go:build linux

package fs

import (
	"errors"

	"golang.org/x/sys/unix"
)

func cloneFile(string, string) error { return errors.ErrUnsupported }

func canReplace(string) bool { return true }

func renameExcl(from, to string) error {
	return unix.Renameat2(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_NOREPLACE)
}

func renameExclAt(fromDir int, from string, toDir int, to string) error {
	return unix.Renameat2(fromDir, from, toDir, to, unix.RENAME_NOREPLACE)
}
