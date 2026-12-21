//go:build darwin

package fs

import "golang.org/x/sys/unix"

// cloneACL is CLONE_ACL from <sys/clonefile.h>; x/sys does not export it.
const cloneACL = 0x4

func cloneFile(src, dst string) error { return unix.Clonefile(src, dst, cloneACL) }

func renameExcl(from, to string) error {
	return unix.RenameatxNp(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_EXCL)
}
