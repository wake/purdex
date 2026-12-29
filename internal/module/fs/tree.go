package fs

// The file tree endpoints (POST /api/fs/tree/{list,create,rename,delete}). Every request names a session; the root is that
// session's working directory, opened with os.Root for the length of the request, and every path is relative to it.
//
// Threat model: the boundary stops the request content (a relative path, a symlink inside the root) from making the daemon
// touch anything outside the root. It does not stop another process on this host from moving a folder out of the root while
// a request is running: such a process runs as the same user, and the admin token that reaches these endpoints can already
// write anywhere through the absolute-path endpoints, so guarding against it would not raise the bar. os.Root has the same
// semantics. The code for an escape is decided after the fact (treeError) and only picks the answer; os.Root does the
// blocking, so a wrong diagnosis can give the wrong code but never lets a request through.

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/wake/purdex/internal/devices"
)

const treeListLimit = 5000

type treeRootReq struct {
	Kind        string `json:"kind"`
	SessionCode string `json:"sessionCode"`
}

type treeReq struct {
	Root       treeRootReq `json:"root"`
	Path       string      `json:"path"`
	From       string      `json:"from"`
	To         string      `json:"to"`
	Kind       string      `json:"kind"`
	ShowHidden bool        `json:"showHidden"`
	// ExpectedRoot is the root the caller's tree was listed from (a list answer's `root`); "" means not checked.
	ExpectedRoot string `json:"expectedRoot"`
}

type treeEntry struct {
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	IsSymlink bool   `json:"isSymlink"`
	Size      int64  `json:"size"`
	Mtime     int64  `json:"mtime"`
}

// openTree answers the checks every tree endpoint shares. On ok the caller owns the returned root and must close it; on
// !ok the response is already written.
func (m *FsModule) openTree(w http.ResponseWriter, r *http.Request) (req treeReq, root *os.Root, abs string, ok bool) {
	if _, isDevice := devices.PrincipalFrom(r.Context()); isDevice {
		jsonError(w, "device principals cannot use the file tree", http.StatusForbidden, "device_forbidden")
		return
	}
	limitBody(w, r, maxBodySize)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	if req.Root.Kind != "session-cwd" || req.Root.SessionCode == "" {
		jsonError(w, "root must be {kind: session-cwd, sessionCode}", http.StatusBadRequest, "invalid_request")
		return
	}
	abs, status, code, err := m.resolveSessionCwd(r.Context(), req.Root.SessionCode, nil)
	if err != nil {
		jsonError(w, err.Error(), status, code)
		return
	}
	// A restarted tmux gives the same session code to another directory: the caller's paths are not of that one.
	if req.ExpectedRoot != "" && req.ExpectedRoot != abs {
		jsonError(w, "the session root is not the expected one", http.StatusConflict, "root_changed")
		return
	}
	root, err = os.OpenRoot(abs)
	if err != nil {
		jsonError(w, "session cwd cannot be opened", http.StatusNotFound, "session_not_found")
		return
	}
	return req, root, abs, true
}

// relPath validates a request path: relative, and not leading out by a lexical `..`. "" is the root and comes back as ".".
func relPath(p string) (string, bool) {
	if filepath.IsAbs(p) || strings.HasPrefix(p, "/") {
		return "", false
	}
	c := filepath.Clean(p)
	if c == ".." || strings.HasPrefix(c, "../") {
		return "", false
	}
	return c, true
}

func outsideRoot(w http.ResponseWriter) {
	jsonError(w, "path is outside the session root", http.StatusBadRequest, "outside_root")
}

// treeError answers a failure from an os.Root call. os.Root's escape error has no sentinel and its text is not matched:
// every failure is diagnosed by walking the path the way os.Root does and checking whether it leaves the root. The
// diagnosis only picks the code; os.Root is what refused.
func treeError(w http.ResponseWriter, abs, rel string, err error) {
	if escapesRoot(abs, rel) {
		outsideRoot(w)
		return
	}
	fsError(w, err)
}

// escapesRoot walks rel under abs one name at a time, following links (also to targets that do not exist), and reports
// whether any step lands outside abs. A name missing inside the root ends the walk: that is not an escape.
func escapesRoot(abs, rel string) bool {
	prefix := strings.TrimSuffix(abs, string(filepath.Separator)) + string(filepath.Separator) // "/" stays "/"
	within := func(p string) bool { return p == abs || strings.HasPrefix(p, prefix) }
	cur, parts := abs, strings.Split(filepath.ToSlash(rel), "/")
	for hops := 0; len(parts) > 0; {
		name := parts[0]
		parts = parts[1:]
		switch name {
		case "", ".":
			continue
		case "..":
			cur = filepath.Dir(cur)
		default:
			cur = filepath.Join(cur, name)
		}
		if !within(cur) {
			return true
		}
		fi, err := os.Lstat(cur)
		if err != nil || fi.Mode()&fs.ModeSymlink == 0 {
			if err != nil {
				return false
			}
			continue
		}
		if hops++; hops > 40 {
			return false // a loop: not an escape this check can see
		}
		target, err := os.Readlink(cur)
		if err != nil {
			return false
		}
		if filepath.IsAbs(target) {
			// restart from the root; a target outside it comes out as ../… and the walk sees it leave
			r, _ := filepath.Rel(abs, filepath.Clean(target))
			cur, parts = abs, append(strings.Split(filepath.ToSlash(r), "/"), parts...)
			continue
		}
		cur = filepath.Dir(cur)
		parts = append(strings.Split(filepath.ToSlash(target), "/"), parts...)
	}
	return false
}

// treePaths validates each given path; on a bad one the response is written. The root is accepted ("." comes back).
func treePaths(w http.ResponseWriter, ps ...string) ([]string, bool) {
	out := make([]string, len(ps))
	for i, p := range ps {
		c, ok := relPath(p)
		if !ok {
			outsideRoot(w)
			return nil, false
		}
		out[i] = c
	}
	return out, true
}

func notRoot(w http.ResponseWriter, p string) bool {
	if p == "." {
		jsonError(w, "the root itself cannot be used here", http.StatusBadRequest, "invalid_request")
		return false
	}
	return true
}

func (m *FsModule) handleTreeList(w http.ResponseWriter, r *http.Request) {
	req, root, abs, ok := m.openTree(w, r)
	if !ok {
		return
	}
	defer root.Close()
	ps, ok := treePaths(w, req.Path)
	if !ok {
		return
	}
	rel := ps[0]
	f, err := root.Open(rel)
	if err != nil {
		treeError(w, abs, rel, err)
		return
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil {
		treeError(w, abs, rel, err)
		return
	} else if !fi.IsDir() {
		jsonError(w, "not a directory", http.StatusBadRequest, "not_dir")
		return
	}
	entries, truncated := []treeEntry{}, false
	for !truncated {
		batch, err := f.ReadDir(1024)
		for _, de := range batch {
			if !req.ShowHidden && strings.HasPrefix(de.Name(), ".") {
				continue
			}
			if len(entries) == treeListLimit {
				truncated = true
				break
			}
			info, ierr := de.Info()
			if errors.Is(ierr, fs.ErrNotExist) {
				continue // gone since the read
			}
			if ierr != nil {
				treeError(w, abs, rel, ierr)
				return
			}
			e := treeEntry{Name: de.Name(), IsDir: info.IsDir(), IsSymlink: info.Mode()&fs.ModeSymlink != 0, Size: info.Size(), Mtime: info.ModTime().UnixMilli()}
			if e.IsSymlink {
				// a link counts as a folder only when it leads to one inside the root; root.Stat refuses the rest
				if ti, terr := root.Stat(path.Join(filepath.ToSlash(rel), de.Name())); terr == nil && ti.IsDir() {
					e.IsDir = true
				}
			}
			entries = append(entries, e)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			treeError(w, abs, rel, err)
			return
		}
	}
	jsonOK(w, map[string]any{"root": abs, "entries": entries, "truncated": truncated})
}

func (m *FsModule) handleTreeCreate(w http.ResponseWriter, r *http.Request) {
	req, root, abs, ok := m.openTree(w, r)
	if !ok {
		return
	}
	defer root.Close()
	ps, ok := treePaths(w, req.Path)
	if !ok || !notRoot(w, ps[0]) {
		return
	}
	rel := ps[0]
	switch req.Kind {
	case "file":
		f, err := root.OpenFile(rel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			treeError(w, abs, rel, err)
			return
		}
		if err := f.Close(); err != nil {
			treeError(w, abs, rel, err)
			return
		}
	case "dir":
		if err := root.Mkdir(rel, 0o755); err != nil {
			treeError(w, abs, rel, err)
			return
		}
	default:
		jsonError(w, "kind must be file or dir", http.StatusBadRequest, "invalid_request")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{"path": rel})
}

func (m *FsModule) handleTreeRename(w http.ResponseWriter, r *http.Request) {
	req, root, abs, ok := m.openTree(w, r)
	if !ok {
		return
	}
	defer root.Close()
	ps, ok := treePaths(w, req.From, req.To)
	if !ok || !notRoot(w, ps[0]) || !notRoot(w, ps[1]) {
		return
	}
	from, to := ps[0], ps[1]
	if to == from || strings.HasPrefix(to, from+"/") {
		jsonError(w, errIntoSelf.Error(), http.StatusBadRequest, "invalid_request")
		return
	}
	// Locked on the same keys a save takes. The folders are opened inside the lock so the gap between holding a descriptor
	// and renaming through it is as short as it can be.
	defer m.lockPaths(filepath.Join(abs, from), filepath.Join(abs, to))()
	fromDir, err := root.Open(filepath.Dir(from))
	if err != nil {
		treeError(w, abs, from, err)
		return
	}
	defer fromDir.Close()
	toDir, err := root.Open(filepath.Dir(to))
	if err != nil {
		treeError(w, abs, to, err)
		return
	}
	defer toDir.Close()
	rename := renameExclAt
	if m.ops.renameExclAt != nil {
		rename = m.ops.renameExclAt
	}
	// No link-and-remove fallback when the volume lacks a no-replace rename: that path has no root protection.
	// A case-only rename on a case-insensitive volume answers EEXIST, like rename.go's; it is a 409 here too.
	if err := rename(int(fromDir.Fd()), filepath.Base(from), int(toDir.Fd()), filepath.Base(to)); err != nil {
		treeError(w, abs, from, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (m *FsModule) handleTreeDelete(w http.ResponseWriter, r *http.Request) {
	req, root, abs, ok := m.openTree(w, r)
	if !ok {
		return
	}
	defer root.Close()
	ps, ok := treePaths(w, req.Path)
	if !ok || !notRoot(w, ps[0]) {
		return
	}
	rel := ps[0]
	if _, err := root.Lstat(rel); err != nil {
		treeError(w, abs, rel, err)
		return
	}
	if err := root.RemoveAll(rel); err != nil {
		treeError(w, abs, rel, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
