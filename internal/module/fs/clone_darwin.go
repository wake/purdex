//go:build darwin

package fs

import "golang.org/x/sys/unix"

// cloneACL is CLONE_ACL from <sys/clonefile.h>; x/sys does not export it.
const cloneACL = 0x4

func cloneFile(src, dst string) error { return unix.Clonefile(src, dst, cloneACL) }

// canReplace is false when an ACL denies deleting the file: a clone carries that ACL and could be neither renamed over
// it nor removed. 1<<12 is _DELETE_OK from <sys/unistd.h>.
func canReplace(p string) bool { return unix.Access(p, 1<<12) == nil }

func renameExcl(from, to string) error {
	return unix.RenameatxNp(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_EXCL)
}

func renameExclAt(fromDir int, from string, toDir int, to string) error {
	return unix.RenameatxNp(fromDir, from, toDir, to, unix.RENAME_EXCL)
}
