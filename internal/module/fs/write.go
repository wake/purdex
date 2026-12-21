package fs

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

var (
	errChanged    = errors.New("file changed on disk")
	errMissing    = errors.New("file is missing on disk")
	errNotRegular = errors.New("path is not a regular file")
)

type writeExpect struct {
	Sha256  string `json:"sha256"`
	Missing bool   `json:"missing"`
}

type writeResult struct {
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime"`
	Stamp  string `json:"stamp"`
	Sha256 string `json:"sha256"`
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// resolveTarget follows symlinks (also dangling ones) so a write goes through a link, not over it.
func resolveTarget(p string) (string, error) {
	for i := 0; i < 40; i++ {
		dir, err := filepath.EvalSymlinks(filepath.Dir(p))
		if err != nil {
			return "", err
		}
		p = filepath.Join(dir, filepath.Base(p))
		fi, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && fi.Mode()&os.ModeSymlink == 0) {
			return p, nil
		}
		if err != nil {
			return "", err
		}
		l, err := os.Readlink(p)
		if err != nil {
			return "", err
		}
		if !filepath.IsAbs(l) {
			l = filepath.Join(dir, l)
		}
		p = filepath.Clean(l)
	}
	return "", syscall.ELOOP
}

// finish closes f, where some filesystems first report a failed write, and describes the file just written. Looking the
// path up again could describe a file another process put there meanwhile, which the client would take for its own write.
func finish(f *os.File, data []byte) (*writeResult, error) {
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return &writeResult{Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), Stamp: stampOf(fi), Sha256: sha256Hex(data)}, nil
}

// writeFile applies the precondition and writes under the per-path lock; target is already symlink-resolved.
func (m *FsModule) writeFile(target string, data []byte, exp *writeExpect) (*writeResult, error) {
	defer m.locks.lock(target)()
	flag := os.O_WRONLY
	if exp != nil {
		flag = os.O_RDWR
	}
	f, err := os.OpenFile(target, flag|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return m.createFile(target, data, exp)
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, errNotRegular
	}
	// One file can have several paths (hard links, case-insensitive volumes), which the path lock tells apart.
	defer m.locks.lock(fileKey(fi))()
	if fi, err = f.Stat(); err != nil {
		return nil, err
	}
	if exp != nil {
		if fi.Size() > m.maxRead {
			return nil, errChanged
		}
		cur, err := io.ReadAll(io.NewSectionReader(f, 0, fi.Size()))
		if err != nil {
			return nil, err
		}
		switch {
		case bytes.Equal(cur, data):
			return &writeResult{Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), Stamp: stampOf(fi), Sha256: sha256Hex(data)}, nil
		case exp.Missing || sha256Hex(cur) != exp.Sha256:
			return nil, errChanged
		}
	}
	if err := f.Truncate(0); err != nil {
		return nil, err
	}
	if _, err := f.WriteAt(data, 0); err != nil {
		return nil, err
	}
	return finish(f, data)
}

func (m *FsModule) createFile(target string, data []byte, exp *writeExpect) (*writeResult, error) {
	if exp != nil && !exp.Missing {
		return nil, errMissing
	}
	f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, fs.ErrExist) {
		return nil, errChanged
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return nil, err
	}
	return finish(f, data)
}
