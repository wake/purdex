package fs

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"syscall"
)

// backupNames lists the backups present now; ones created later belong to live writes.
func (m *FsModule) backupNames() []string {
	if m.dataDir == "" {
		return nil
	}
	es, _ := os.ReadDir(m.recoveryRoot())
	var names []string
	for _, e := range es {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	return names
}

// recoverAll settles the backups a crash left behind. shortcut: runs once at startup, so a backup kept here waits for the next restart.
func (m *FsModule) recoverAll(names []string) {
	for _, n := range names {
		m.recoverOne(filepath.Join(m.recoveryRoot(), n))
	}
}

// sameBytes reports whether the first n bytes of a and b are equal.
func sameBytes(a, b io.ReaderAt, n int64) bool {
	x, y := make([]byte, 64<<10), make([]byte, 64<<10)
	for off := int64(0); off < n; {
		k := int(min(int64(len(x)), n-off))
		if got, _ := a.ReadAt(x[:k], off); got < k {
			return false
		}
		if got, _ := b.ReadAt(y[:k], off); got < k {
			return false
		}
		if string(x[:k]) != string(y[:k]) {
			return false
		}
		off += int64(k)
	}
	return true
}

func (m *FsModule) recoverOne(dir string) {
	mb, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if errors.Is(err, fs.ErrNotExist) { // meta is written last: the file was never touched
		os.RemoveAll(dir)
		return
	}
	var meta backupMeta
	if err != nil || json.Unmarshal(mb, &meta) != nil || meta.Path == "" {
		log.Printf("[fs] recovery: unreadable backup kept: %s", dir)
		return
	}
	keep := func(why string) { log.Printf("[fs] recovery: %s; backup kept: %s (file %s)", why, dir, meta.Path) }
	orig, err1 := os.Open(filepath.Join(dir, "orig"))
	next, err2 := os.Open(filepath.Join(dir, "new"))
	if err1 == nil {
		defer orig.Close()
	}
	if err2 == nil {
		defer next.Close()
	}
	if err1 != nil || err2 != nil {
		keep("backup content unreadable")
		return
	}
	ofi, err1 := orig.Stat()
	nfi, err2 := next.Stat()
	if err1 != nil || err2 != nil {
		keep("backup content unreadable")
		return
	}
	defer m.locks.lock(meta.Path)()
	f, err := os.OpenFile(meta.Path, os.O_RDWR|syscall.O_NONBLOCK, 0)
	if err != nil {
		keep("cannot open the file")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || sysOf(fi).dev != meta.Dev || sysOf(fi).ino != meta.Ino {
		keep("the path is not the file that was backed up")
		return
	}
	defer m.locks.lock(fileKey(fi))()
	if fi, err = f.Stat(); err != nil { // a write through another name may have finished while we waited
		keep("cannot read the file")
		return
	}
	size := fi.Size()
	matches := func(ref *os.File, n int64, exact bool) bool {
		return (size == n || (!exact && size < n)) && sameBytes(f, ref, size)
	}
	switch {
	case size > ofi.Size() && size > nfi.Size():
		keep("the file changed after the crash")
	case matches(orig, ofi.Size(), true) || matches(next, nfi.Size(), true):
		os.RemoveAll(dir)
	case matches(next, nfi.Size(), false) || matches(orig, ofi.Size(), false):
		if err := m.overwrite(f, io.NewSectionReader(orig, 0, ofi.Size())); err != nil {
			keep("restore failed")
			return
		}
		os.RemoveAll(dir)
	default:
		keep("the file changed after the crash")
	}
}
