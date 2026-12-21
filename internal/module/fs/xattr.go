package fs

import (
	"errors"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// copyXattrs copies every extended attribute (on Linux this carries the POSIX ACLs).
func copyXattrs(src, dst *os.File) error {
	sfd, dfd := int(src.Fd()), int(dst.Fd())
	n, err := unix.Flistxattr(sfd, nil)
	if err != nil {
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.ENODATA) {
			return nil
		}
		return err
	}
	if n == 0 {
		return nil
	}
	names := make([]byte, n)
	if n, err = unix.Flistxattr(sfd, names); err != nil {
		return err
	}
	for _, name := range strings.Split(string(names[:n]), "\x00") {
		if name == "" {
			continue
		}
		sz, err := unix.Fgetxattr(sfd, name, nil)
		if err != nil {
			return err
		}
		val := make([]byte, sz)
		if sz > 0 { // an empty buffer would only ask for the size again
			if sz, err = unix.Fgetxattr(sfd, name, val); err != nil {
				return err
			}
		}
		if err := unix.Fsetxattr(dfd, name, val[:sz], 0); err != nil {
			return err
		}
	}
	return nil
}
