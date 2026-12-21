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
		dropBackup(dir)
		return
	}
	var meta backupMeta
	if err != nil || json.Unmarshal(mb, &meta) != nil || meta.Path == "" {
		log.Printf("[fs] recovery: unreadable backup kept: %s", dir)
		return
	}
	keep := func(why string) { log.Printf("[fs] recovery: %s; backup kept: %s (file %s)", why, dir, meta.Path) }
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
	if err := m.settle(f, dir, false); err != nil {
		keep(err.Error())
	}
}

// settle decides from f's content what an interrupted overwrite left, and puts the original back only when the file is
// what our own write or restore leaves half way; writeFailed also takes back a complete write that reported an error.
// Anything else is someone's later work: the file is left alone and the backup stays.
func (m *FsModule) settle(f *os.File, dir string, writeFailed bool) error {
	orig, err := os.Open(filepath.Join(dir, "orig"))
	if err != nil {
		return errors.New("backup content unreadable")
	}
	defer orig.Close()
	next, err := os.Open(filepath.Join(dir, "new"))
	if err != nil {
		return errors.New("backup content unreadable")
	}
	defer next.Close()
	ofi, err1 := orig.Stat()
	nfi, err2 := next.Stat()
	fi, err3 := f.Stat()
	if err := errors.Join(err1, err2, err3); err != nil {
		return err
	}
	size := fi.Size()
	startsLike := func(ref *os.File, n int64) bool { return size <= n && sameBytes(f, ref, size) }
	isOrig, isNew := startsLike(orig, ofi.Size()), startsLike(next, nfi.Size())
	if err := m.beforeCommit(); err != nil {
		return err
	}
	// comparing takes time on a large file: look once more before acting on the answer
	if cur, err := f.Stat(); err != nil || stampOf(cur) != stampOf(fi) {
		return errChanged
	}
	switch {
	case !isOrig && !isNew:
		return errChanged
	case isOrig && size == ofi.Size(), isNew && size == nfi.Size() && !writeFailed:
		dropBackup(dir)
		return nil
	}
	if err := m.overwrite(f, io.NewSectionReader(orig, 0, ofi.Size())); err != nil {
		return err
	}
	dropBackup(dir)
	return nil
}
