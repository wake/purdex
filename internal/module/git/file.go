package git

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

const (
	maxSide     = 2 << 20 // a side bigger than this is not sent
	binaryProbe = 8000
	submodule   = "160000"
)

// FileView is the response of the file endpoint; the two sides are only there when Kind is "text".
type FileView struct {
	Path     string  `json:"path"`
	Kind     string  `json:"kind"`
	Original *string `json:"original,omitempty"`
	Modified *string `json:"modified,omitempty"`
}

var errNotRegular = errors.New("git: not a regular file")

// openRegular opens a file without blocking on a pipe and checks, on the opened handle, that it is a regular file.
func openRegular(rt *os.Root, name string) (*os.File, os.FileInfo, error) {
	h, err := rt.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	fi, err := h.Stat()
	if err == nil && !fi.Mode().IsRegular() {
		err = errNotRegular
	}
	if err != nil {
		h.Close()
		return nil, nil, err
	}
	return h, fi, nil
}

func isAllZero(s string) bool { return strings.Trim(s, "0") == "" }

// original is the file's content at the status's rev, by the old oid the status recorded (spec 3.3).
func (r runner) original(ctx context.Context, rp *repo, rev string, f file) (data []byte, tooLarge bool, err error) {
	if f.Status == "untracked" {
		return nil, false, nil
	}
	oid := f.oldOID
	if oid == "" && f.Status == "conflicted" {
		// git diff leaves out a conflicted file whose content equals the rev's; the path is the one git listed, taken literally
		out, err := r.run(ctx, "lstree", rp.root, append(append([]string{}, rp.env...), "GIT_LITERAL_PATHSPECS=1"), "ls-tree", "-z", rev, "--", f.Path)
		if err != nil {
			return nil, false, err
		}
		meta, _, _ := strings.Cut(string(out), "\t")
		if p := strings.Fields(meta); len(p) == 3 && p[1] == "blob" {
			oid = p[2]
		}
	}
	if oid == "" || isAllZero(oid) {
		return nil, false, nil
	}
	sz, err := r.run(ctx, "catsize", rp.root, rp.env, "cat-file", "-s", oid)
	if err != nil {
		return nil, false, err
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(string(sz)), 10, 64); err != nil || n > maxSide {
		return nil, err == nil, err
	}
	data, err = r.run(ctx, "catfile", rp.root, rp.env, "cat-file", "blob", oid)
	return data, false, err
}

// absent is a path that is not there; any other error (permissions, I/O) must not look like an empty file.
func absent(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)
}

// readWorktree reads path as git sees it: a symlink is its target, a missing file or one behind a symlinked directory is empty,
// only a regular file of at most maxSide is read. os.Root follows symlinks inside the root, so each directory is Lstat-ed and
// the opened one must be the same file; one replaced in between is errStaleRev, not an empty side.
func readWorktree(root, path string) (data []byte, tooLarge bool, err error) {
	rt, err := os.OpenRoot(root)
	if err != nil {
		return nil, false, err
	}
	parts := strings.Split(path, "/")
	for _, c := range parts[:len(parts)-1] {
		fi, err := rt.Lstat(c)
		if err == nil && !fi.IsDir() {
			err = syscall.ENOTDIR
		}
		var next *os.Root
		if err == nil {
			if next, err = rt.OpenRoot(c); err == nil {
				var nfi os.FileInfo
				if nfi, err = next.Stat("."); err == nil && !os.SameFile(fi, nfi) {
					err = errStaleRev
				}
				if err != nil {
					next.Close()
				}
			}
		}
		rt.Close()
		if err != nil {
			return nil, false, ignoreAbsent(err)
		}
		rt = next
	}
	defer rt.Close()
	name := parts[len(parts)-1]
	lfi, err := rt.Lstat(name)
	if err != nil {
		return nil, false, ignoreAbsent(err)
	}
	switch {
	case lfi.Mode()&os.ModeSymlink != 0:
		t, err := rt.Readlink(name)
		return []byte(t), false, ignoreAbsent(err)
	case !lfi.Mode().IsRegular():
		return nil, false, nil
	}
	h, fi, err := openRegular(rt, name)
	if errors.Is(err, errNotRegular) {
		return nil, false, errStaleRev
	}
	if err != nil {
		return nil, false, ignoreAbsent(err)
	}
	defer h.Close()
	if !os.SameFile(lfi, fi) {
		return nil, false, errStaleRev
	}
	data, err = io.ReadAll(io.LimitReader(h, maxSide+1))
	return data, len(data) > maxSide, err
}

func ignoreAbsent(err error) error {
	if absent(err) {
		return nil
	}
	return err
}

// file reads both sides of f and decides how they are shown (spec 3.3).
func (r runner) file(ctx context.Context, rp *repo, rev string, f file) (*FileView, error) {
	v := &FileView{Path: f.Path, Kind: "submodule"}
	if f.oldMode == submodule || f.newMode == submodule {
		return v, nil
	}
	orig, big1, err := r.original(ctx, rp, rev, f)
	if err != nil {
		return nil, err
	}
	mod, big2, err := readWorktree(rp.root, f.Path)
	if err != nil {
		return nil, err
	}
	switch {
	case big1 || big2:
		v.Kind = "too_large"
	case !textual(orig) || !textual(mod):
		v.Kind = "binary"
	default:
		v.Kind = "text"
		o, m := string(orig), string(mod)
		v.Original, v.Modified = &o, &m
	}
	return v, nil
}

func textual(b []byte) bool {
	return bytes.IndexByte(b[:min(len(b), binaryProbe)], 0) < 0 && utf8.Valid(b)
}
