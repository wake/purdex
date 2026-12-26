package fs

import (
	"bytes"
	"errors"
	"fmt"
	"io"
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
	// errSourceLeft means the target is complete but the old name is still there too.
	errSourceLeft = errors.New("the new name was created, but the old one could not be removed")
)

// fsOps are the seams tests use to inject failures; nil fields use the real thing.
type fsOps struct {
	cloneFile    func(src, dst string) error
	copyAttrs    func(src, dst *os.File) error
	beforeCommit func() error // after the new content is ready, before it replaces the old
	renameExcl   func(from, to string) error
	renameExclAt func(fromDir int, from string, toDir int, to string) error // the tree's rename, relative to two open folders
	linkFile     func(from, to string) error
	syncDir      func(dir string) error
	closeFile    func(f *os.File) error              // must still release the descriptor
	overwrite    func(f *os.File, r io.Reader) error // replaces the in-place truncate, write and flush; also used to restore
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
func (m *FsModule) syncParent(p string) { m.syncDir(filepath.Dir(p)) }

func isUnsupported(err error) bool {
	return errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS)
}

// flush forces f's content out; a volume without fsync still reports a lost write on close.
func flush(f *os.File) error {
	if err := f.Sync(); !isUnsupported(err) {
		return err
	}
	return nil
}

// seal flushes and closes a finished temp file. Every write error has to surface here: the swap cannot be undone.
func (m *FsModule) seal(tmp *os.File) (os.FileInfo, error) {
	if err := flush(tmp); err != nil {
		return nil, err
	}
	fi, err := tmp.Stat()
	if err != nil {
		return nil, err
	}
	return fi, m.close(tmp)
}

// landed describes sealed content after its rename, which changed the ctime. When anything else touched the path
// meanwhile the pre-rename stamp stays: it never matches the disk again, so the client looks at the content.
func landed(target string, fi os.FileInfo, data []byte) *writeResult {
	if cur, err := os.Lstat(target); err == nil && os.SameFile(cur, fi) && cur.Size() == fi.Size() && cur.ModTime().Equal(fi.ModTime()) {
		fi = cur
	}
	return resultOf(fi, data)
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
// changed since f was opened.
func (m *FsModule) replaceAtomic(target string, f *os.File, fi os.FileInfo, data []byte) (*writeResult, error) {
	rec := sysOf(fi)
	if rec.nlink > 1 || !canReplace(target) {
		return nil, errInPlace
	}
	tmpPath, release := m.newTemp(target)
	defer release()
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
	if tfi, err = m.seal(tmp); err != nil {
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
	return landed(target, tfi, data), nil
}

// overwriteInPlace rewrites f after backing it up, and puts the original back when the write fails.
func (m *FsModule) overwriteInPlace(target string, f *os.File, fi os.FileInfo, data []byte) (*writeResult, error) {
	if m.dataDir == "" {
		return nil, errNoRecovery
	}
	dir, err := m.newBackup(target, fi, data)
	if err != nil {
		return nil, err
	}
	drop := func() {
		if dir != "" {
			dropBackup(dir)
		}
	}
	// the backup is only valid while the file is what it was copied from, so recheck after taking it
	if err := m.beforeCommit(); err != nil {
		drop()
		return nil, err
	}
	if err := sameFile(target, fi); err != nil {
		drop()
		return nil, err
	}
	if werr := m.overwrite(f, bytes.NewReader(data)); werr != nil {
		if dir == "" {
			return nil, werr
		}
		// f may be write-only, and settling reads the file first
		rw, rerr := os.OpenFile(target, os.O_RDWR|unix.O_NONBLOCK, 0)
		if rerr == nil {
			defer rw.Close()
			if cur, serr := rw.Stat(); serr != nil || !os.SameFile(cur, fi) {
				rerr = errChanged
			} else {
				rerr = m.settle(rw, dir, true)
			}
		}
		if rerr != nil {
			return nil, fmt.Errorf("%w; the original was not restored (%v) and is kept in %s", werr, rerr, dir)
		}
		return nil, werr
	}
	res, err := m.finish(f, data)
	if err != nil && dir != "" {
		return nil, fmt.Errorf("%w; a backup of the original is kept in %s", err, dir)
	}
	drop()
	return res, err
}

func (m *FsModule) createAtomic(target string, data []byte) (*writeResult, error) {
	tmpPath, release := m.newTemp(target)
	defer release()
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
	fi, err := m.seal(tmp)
	if err != nil {
		return nil, err
	}
	if err = m.beforeCommit(); err != nil {
		return nil, err
	}
	if err = m.moveNoReplace(tmpPath, target); err != nil && !errors.Is(err, errSourceLeft) {
		if errors.Is(err, fs.ErrExist) {
			err = errChanged
		}
		return nil, err
	}
	moved = err == nil
	m.syncParent(target)
	return landed(target, fi, data), nil
}

// createDirect writes the new file straight to its name. shortcut: on volumes with neither no-replace rename nor hard
// links (exFAT, some SMB) a failure leaves a partial new file; deleting it by name could hit someone else's file.
func (m *FsModule) createDirect(target string, data []byte) (*writeResult, error) {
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
	if err := flush(f); err != nil {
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
	// another process may have put a new file at from since the link; removing that would lose it
	a, aerr := os.Lstat(from)
	b, berr := os.Lstat(to)
	if aerr != nil || berr != nil || !os.SameFile(a, b) || os.Remove(from) != nil {
		return errSourceLeft
	}
	return nil
}
