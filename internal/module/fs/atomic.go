package fs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

var (
	// errInPlace means replacing the inode would break something (links, owner, attributes, dir perms).
	errInPlace = errors.New("in-place overwrite required")
	// errNoExclusiveMove means the volume has neither a no-replace rename nor hard links.
	errNoExclusiveMove = errors.New("rename without overwrite is not supported on this filesystem")
)

// fsOps are the seams tests use to inject failures; nil fields use the real thing.
type fsOps struct {
	cloneFile    func(src, dst string) error
	copyAttrs    func(src, dst *os.File) error
	beforeCommit func() error // after the new content is ready, before it replaces the old
	renameExcl   func(from, to string) error
	linkFile     func(from, to string) error
	syncDir      func(dir string) error
	closeFile    func(f *os.File) error // must still release the descriptor
}

func (m *FsModule) close(f *os.File) error {
	if m.ops.closeFile != nil {
		return m.ops.closeFile(f)
	}
	return f.Close()
}

func (m *FsModule) beforeCommit() error {
	if m.ops.beforeCommit != nil {
		return m.ops.beforeCommit()
	}
	return nil
}

// syncParent flushes the rename itself; the content is already in place, so a volume that cannot do it is not a failed save.
func (m *FsModule) syncParent(p string) {
	if m.ops.syncDir != nil {
		m.ops.syncDir(filepath.Dir(p))
		return
	}
	if d, err := os.Open(filepath.Dir(p)); err == nil {
		d.Sync()
		d.Close()
	}
}

func isUnsupported(err error) bool {
	return errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS)
}

// tempName is independent of the original name: a name near NAME_MAX would not fit a prefix and suffix.
func tempName(target string) string {
	var b [8]byte
	rand.Read(b[:])
	return filepath.Join(filepath.Dir(target), ".pdx-"+hex.EncodeToString(b[:]))
}

// sameFile reports errChanged unless the path still leads to the file recorded in fi, unmodified and with the same links.
func sameFile(target string, fi os.FileInfo) error {
	cur, err := os.Lstat(target)
	if err != nil || !cur.Mode().IsRegular() {
		return errChanged
	}
	a, b := sysOf(fi), sysOf(cur)
	if a.dev != b.dev || a.ino != b.ino || a.nlink != b.nlink || stampOf(fi) != stampOf(cur) {
		return errChanged
	}
	return nil
}

// tempLike makes a temp file carrying src's mode, ACL and xattrs, or errInPlace if any of that cannot be carried over.
// Not detectable: macOS ACLs on a volume without clonefile support are lost, and so are other attributes the volume hides.
func (m *FsModule) tempLike(src *os.File, srcPath, dst string, fi os.FileInfo) (*os.File, error) {
	clone := cloneFile
	if m.ops.cloneFile != nil {
		clone = m.ops.cloneFile
	}
	if clone(srcPath, dst) == nil {
		// write-only: a file the daemon may write but not read still clones
		t, err := os.OpenFile(dst, os.O_WRONLY, 0)
		if err == nil {
			if err = t.Truncate(0); err == nil {
				return t, nil
			}
			t.Close()
		}
		os.Remove(dst)
	}
	t, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrPermission) {
		return nil, errInPlace
	}
	if err != nil {
		return nil, err
	}
	attrs := copyXattrs
	if m.ops.copyAttrs != nil {
		attrs = m.ops.copyAttrs
	}
	if t.Chmod(fi.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky)) != nil || attrs(src, t) != nil {
		t.Close()
		os.Remove(dst)
		return nil, errInPlace
	}
	return t, nil
}

// replaceAtomic writes data to a sibling temp file and renames it over target, unless the file's identity
// changed since f was opened. The result comes from the temp file's own descriptor, after the rename changed its ctime.
func (m *FsModule) replaceAtomic(target string, f *os.File, fi os.FileInfo, data []byte) (*writeResult, error) {
	rec := sysOf(fi)
	if rec.nlink > 1 || !canReplace(target) {
		return nil, errInPlace
	}
	tmpPath := tempName(target)
	tmp, err := m.tempLike(f, target, tmpPath, fi)
	if err != nil {
		return nil, err
	}
	swapped := false
	defer func() {
		if !swapped {
			tmp.Close()
			os.Remove(tmpPath)
		}
	}()
	tfi, err := tmp.Stat()
	if err != nil {
		return nil, err
	}
	if s := sysOf(tfi); s.uid != rec.uid || s.gid != rec.gid {
		return nil, errInPlace
	}
	if _, err = tmp.Write(data); err != nil {
		return nil, err
	}
	if err = tmp.Sync(); err != nil {
		return nil, err
	}
	if err = m.beforeCommit(); err != nil {
		return nil, err
	}
	if err = sameFile(target, fi); err != nil {
		return nil, err
	}
	if err = os.Rename(tmpPath, target); err != nil {
		if errors.Is(err, fs.ErrPermission) { // e.g. an ACL that denies delete on the old file, which does not stop writing it
			err = errInPlace
		}
		return nil, err
	}
	swapped = true
	m.syncParent(target)
	return m.finish(tmp, data)
}

// overwriteInPlace truncates and rewrites f. shortcut: no backup yet, a crash between truncate and write loses the old content; 1a3 adds fs-recovery.
func (m *FsModule) overwriteInPlace(target string, f *os.File, fi os.FileInfo, data []byte) (*writeResult, error) {
	if err := m.beforeCommit(); err != nil {
		return nil, err
	}
	if err := sameFile(target, fi); err != nil {
		return nil, err
	}
	if err := f.Truncate(0); err != nil {
		return nil, err
	}
	if _, err := f.WriteAt(data, 0); err != nil {
		return nil, err
	}
	return m.finish(f, data)
}

func (m *FsModule) createAtomic(target string, data []byte) (*writeResult, error) {
	tmpPath := tempName(target)
	tmp, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return nil, err
	}
	moved := false
	defer func() {
		if !moved {
			tmp.Close()
			os.Remove(tmpPath)
		}
	}()
	if _, err = tmp.Write(data); err != nil {
		return nil, err
	}
	if err = tmp.Sync(); err != nil {
		return nil, err
	}
	if err = m.beforeCommit(); err != nil {
		return nil, err
	}
	if err = m.moveNoReplace(tmpPath, target); err != nil {
		if errors.Is(err, fs.ErrExist) {
			err = errChanged
		}
		return nil, err
	}
	moved = true
	m.syncParent(target)
	return m.finish(tmp, data)
}

// createDirect writes the new file in place of the target. shortcut: on volumes with neither no-replace rename nor
// hard links (exFAT, some SMB) a crash mid-write leaves a partial new file; there is no old content to lose.
func (m *FsModule) createDirect(target string, data []byte) (res *writeResult, err error) {
	f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, fs.ErrExist) {
		return nil, errChanged
	}
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			f.Close()
			os.Remove(target) // only ever a file this call just created
		}
	}()
	if _, err = f.Write(data); err != nil {
		return nil, err
	}
	if err = f.Sync(); err != nil {
		return nil, err
	}
	return m.finish(f, data)
}

// moveNoReplace renames without ever overwriting to. Where the volume lacks that, a regular file is moved with
// link then unlink, which also refuses an existing target; anything else is refused. There is deliberately no
// check-then-rename fallback: it would overwrite a file that appears in between.
func (m *FsModule) moveNoReplace(from, to string) error {
	rename := renameExcl
	if m.ops.renameExcl != nil {
		rename = m.ops.renameExcl
	}
	err := rename(from, to)
	if !isUnsupported(err) {
		return err
	}
	fi, err := os.Lstat(from)
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return errNoExclusiveMove
	}
	link := os.Link
	if m.ops.linkFile != nil {
		link = m.ops.linkFile
	}
	if err := link(from, to); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return err
		}
		return errNoExclusiveMove
	}
	return os.Remove(from)
}
