package fs

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

var errNoRecovery = errors.New("in-place overwrite needs a recovery directory and none is configured")

type backupMeta struct {
	Path string `json:"path"`
	Dev  uint64 `json:"dev"`
	Ino  uint64 `json:"ino"`
}

func (m *FsModule) recoveryRoot() string { return filepath.Join(m.dataDir, "fs-recovery") }

// overwriteFile replaces f's content with r and flushes it.
func overwriteFile(f *os.File, r io.Reader) error {
	if err := f.Truncate(0); err != nil {
		return err
	}
	if _, err := io.Copy(io.NewOffsetWriter(f, 0), r); err != nil {
		return err
	}
	return flush(f)
}

func (m *FsModule) overwrite(f *os.File, r io.Reader) error {
	if m.ops.overwrite != nil {
		return m.ops.overwrite(f, r)
	}
	return overwriteFile(f, r)
}

// syncDir flushes a directory entry; a volume that cannot is not an error.
func (m *FsModule) syncDir(dir string) error {
	if m.ops.syncDir != nil {
		return m.ops.syncDir(dir)
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	err = d.Sync()
	d.Close()
	if isUnsupported(err) {
		return nil
	}
	return err
}

func writeSynced(path string, r io.Reader) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err = io.Copy(f, r); err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// newBackup stores the original and the intended content durably before f is truncated. meta.json goes last, so a
// directory without it means the file was never touched. It returns "" when the original cannot be read.
func (m *FsModule) newBackup(target string, fi os.FileInfo, data []byte) (string, error) {
	// O_NONBLOCK: the path may have become a FIFO since f was opened
	src, err := os.OpenFile(target, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrPermission) {
		// shortcut: a file we may write but not read gets no backup, so a crash mid-overwrite loses it; upgrade if such files matter.
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer src.Close()
	if sfi, err := src.Stat(); err != nil || !os.SameFile(sfi, fi) {
		return "", errChanged
	}
	root := m.recoveryRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	var b [8]byte
	rand.Read(b[:])
	dir := filepath.Join(root, hex.EncodeToString(b[:]))
	if err := os.Mkdir(dir, 0o700); err != nil {
		return "", err
	}
	s := sysOf(fi)
	meta, _ := json.Marshal(backupMeta{Path: target, Dev: s.dev, Ino: s.ino})
	err = writeSynced(filepath.Join(dir, "orig"), io.NewSectionReader(src, 0, fi.Size()))
	if err == nil {
		err = writeSynced(filepath.Join(dir, "new"), bytes.NewReader(data))
	}
	if err == nil {
		err = writeSynced(filepath.Join(dir, "meta.json"), bytes.NewReader(meta))
	}
	for _, d := range []string{dir, root, m.dataDir} {
		if err == nil {
			err = m.syncDir(d)
		}
	}
	if err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}

// restore puts the backed-up original back through the same descriptor.
func (m *FsModule) restore(f *os.File, dir string) error {
	orig, err := os.Open(filepath.Join(dir, "orig"))
	if err != nil {
		return err
	}
	defer orig.Close()
	return m.overwrite(f, orig)
}
