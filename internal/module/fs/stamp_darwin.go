//go:build darwin

package fs

import (
	"os"
	"syscall"
)

func sysOf(fi os.FileInfo) fileSys {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return fileSys{}
	}
	return fileSys{dev: uint64(st.Dev), ino: uint64(st.Ino), nlink: uint64(st.Nlink), uid: st.Uid, gid: st.Gid, ctimeNs: st.Ctimespec.Nano()}
}
