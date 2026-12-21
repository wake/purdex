package fs

import (
	"fmt"
	"os"
)

// fileSys is the part of stat(2) the safe-write path compares; filled per platform.
type fileSys struct {
	dev, ino uint64
	nlink    uint64
	uid, gid uint32
	ctimeNs  int64
}

// fileKey names the file itself, whatever path led to it; it never collides with a path key, which starts with "/".
func fileKey(fi os.FileInfo) string {
	s := sysOf(fi)
	return fmt.Sprintf("%d:%d", s.dev, s.ino)
}

// stampOf is an opaque change marker (mtime ns, ctime ns, size); clients only compare it for equality.
func stampOf(fi os.FileInfo) string {
	return fmt.Sprintf("%d-%d-%d", fi.ModTime().UnixNano(), sysOf(fi).ctimeNs, fi.Size())
}
