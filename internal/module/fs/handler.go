package fs

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const (
	maxBodySize  = 1 << 20  // 1 MB — general request body limit
	maxWriteSize = 20 << 20 // 20 MB — write endpoint body limit (base64 ≈ 15 MB decoded)
	maxReadSize  = 10 << 20 // 10 MB — read file size limit
)

// limitBody applies a MaxBytesReader to the request body.
func limitBody(w http.ResponseWriter, r *http.Request, n int64) {
	r.Body = http.MaxBytesReader(w, r.Body, n)
}

// ── shared types ────────────────────────────────────────────────────────────

type pathRequest struct {
	Path string `json:"path"`
}

type fileEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// ── shared helpers ───────────────────────────────────────────────────────────

func decodePath(r *http.Request) (string, error) {
	var req pathRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		return "", err
	}
	return req.Path, nil
}

func validatePath(path string) bool {
	return filepath.IsAbs(filepath.Clean(path))
}

func jsonError(w http.ResponseWriter, msg string, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": msg, "code": code})
}

func jsonOK(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(data)
}

// ── handlers ─────────────────────────────────────────────────────────────────

// handleList reads a directory and returns its entries (hidden files skipped unless showHidden,
// directories sorted first then alphabetically).
func (m *FsModule) handleList(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		Path       string `json:"path"`
		ShowHidden bool   `json:"showHidden"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	path := filepath.Clean(req.Path)
	if !validatePath(path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	entries, err := os.ReadDir(path)
	if err != nil {
		if info, statErr := os.Stat(path); statErr == nil && !info.IsDir() {
			jsonError(w, err.Error(), http.StatusBadRequest, "not_directory")
			return
		}
		fsError(w, err)
		return
	}

	result := make([]fileEntry, 0, len(entries))
	for _, e := range entries {
		if !req.ShowHidden && strings.HasPrefix(e.Name(), ".") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		result = append(result, fileEntry{
			Name:  e.Name(),
			IsDir: e.IsDir(),
			Size:  info.Size(),
		})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].IsDir != result[j].IsDir {
			return result[i].IsDir
		}
		return result[i].Name < result[j].Name
	})

	jsonOK(w, map[string]any{
		"path":    path,
		"entries": result,
	})
}

// handleRead returns the raw bytes of a file with Content-Type: application/octet-stream.
func (m *FsModule) handleRead(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		Path string `json:"path"`
		Head bool   `json:"head"` // first maxRead bytes, never too_large
		Full bool   `json:"full"` // whole file streamed, no limit
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	path := filepath.Clean(req.Path)
	if !validatePath(path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}
	if req.Head && req.Full {
		jsonError(w, "head and full are mutually exclusive", http.StatusBadRequest, "invalid_request")
		return
	}

	// O_NONBLOCK keeps open(2) on a FIFO without a writer from blocking this
	// goroutine forever; it has no effect on regular files. The regular-file
	// check below runs on the same fd, so there is no TOCTOU window.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		fsError(w, err)
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		fsError(w, err)
		return
	}
	if info.IsDir() {
		jsonError(w, "path is a directory", http.StatusBadRequest, "is_directory")
		return
	}
	if !info.Mode().IsRegular() {
		jsonError(w, "path is not a regular file", http.StatusBadRequest, "not_regular")
		return
	}
	if !req.Head && !req.Full && info.Size() > m.maxRead {
		jsonError(w, "file too large (max 10 MB)", http.StatusRequestEntityTooLarge, "too_large")
		return
	}

	// Read via the open fd to avoid TOCTOU between stat and read.
	if req.Full {
		w.Header().Set("Content-Type", "application/octet-stream")
		// CopyN pins the body to the advertised length even if the file grows.
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		io.CopyN(w, f, info.Size())
		return
	}
	// Buffered so a file that grew after stat is a clean 413 / error, not a
	// 200 with a body cut mid-way.
	stamp := stampOf(info)
	data, over, err := readCapped(f, m.maxRead)
	if err != nil {
		fsError(w, err)
		return
	}
	if over {
		if !req.Head {
			jsonError(w, "file too large (max 10 MB)", http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		data = data[:m.maxRead]
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	if !req.Head {
		sum := sha256.Sum256(data)
		w.Header().Set("X-Pdx-File-Sha256", hex.EncodeToString(sum[:]))
		w.Header().Set("X-Pdx-File-Stamp", stamp)
	}
	w.Write(data)
}

// handleWrite decodes base64 content and writes it to a file,
// auto-creating parent directories as needed. Returns 204.
func (m *FsModule) handleWrite(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxWriteSize)
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	req.Path = filepath.Clean(req.Path)
	if !validatePath(req.Path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	data, err := base64.StdEncoding.DecodeString(req.Content)
	if err != nil {
		jsonError(w, "content must be base64 encoded", http.StatusBadRequest, "invalid_request")
		return
	}
	if int64(len(data)) > m.maxRead {
		jsonError(w, "content too large (max 10 MB)", http.StatusRequestEntityTooLarge, "too_large")
		return
	}

	if err := os.MkdirAll(filepath.Dir(req.Path), 0o755); err != nil {
		fsError(w, err)
		return
	}
	// O_NONBLOCK keeps a write-open of a FIFO from blocking; no O_TRUNC so
	// nothing is destroyed before the type check on the same fd.
	f, err := os.OpenFile(req.Path, os.O_WRONLY|os.O_CREATE|syscall.O_NONBLOCK, 0o644)
	if err != nil {
		fsError(w, err)
		return
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		fsError(w, err)
		return
	}
	if !info.Mode().IsRegular() {
		f.Close()
		jsonError(w, "path is not a regular file", http.StatusBadRequest, "not_regular")
		return
	}
	if err := f.Truncate(0); err != nil {
		f.Close()
		fsError(w, err)
		return
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		fsError(w, err)
		return
	}
	if err := f.Close(); err != nil {
		fsError(w, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// handleStat returns metadata about a file or directory.
func (m *FsModule) handleStat(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	path, err := decodePath(r)
	if err != nil {
		badBody(w, err)
		return
	}
	path = filepath.Clean(path)
	if !validatePath(path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	info, err := os.Stat(path)
	if err != nil {
		fsError(w, err)
		return
	}

	jsonOK(w, map[string]any{
		"size":        info.Size(),
		"mtime":       info.ModTime().UnixMilli(),
		"isDirectory": info.IsDir(),
		"isFile":      info.Mode().IsRegular(),
		"stamp":       stampOf(info),
	})
}

// handleMkdir creates a directory, optionally creating parents. Returns 204.
func (m *FsModule) handleMkdir(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		Path      string `json:"path"`
		Recursive bool   `json:"recursive"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	req.Path = filepath.Clean(req.Path)
	if !validatePath(req.Path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	var err error
	if req.Recursive {
		err = os.MkdirAll(req.Path, 0o755)
	} else {
		err = os.Mkdir(req.Path, 0o755)
	}
	if err != nil {
		fsError(w, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// handleDelete removes a file or directory, optionally recursive. Returns 204.
func (m *FsModule) handleDelete(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		Path      string `json:"path"`
		Recursive bool   `json:"recursive"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	req.Path = filepath.Clean(req.Path)
	if !validatePath(req.Path) {
		jsonError(w, "path must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	// Reject recursive delete on shallow paths (depth < 3) to prevent catastrophic mistakes.
	// e.g. /, /Users, /Users/wake are rejected; /Users/wake/projects is allowed.
	if req.Recursive && strings.Count(req.Path, string(filepath.Separator)) < 3 {
		jsonError(w, "recursive delete rejected: path too shallow", http.StatusForbidden, "permission_denied")
		return
	}

	var err error
	if req.Recursive {
		err = os.RemoveAll(req.Path)
	} else {
		err = os.Remove(req.Path)
	}
	if err != nil {
		fsError(w, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// handleRename renames/moves a file or directory from → to. Returns 204.
func (m *FsModule) handleRename(w http.ResponseWriter, r *http.Request) {
	limitBody(w, r, maxBodySize)
	var req struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		badBody(w, err)
		return
	}
	req.From = filepath.Clean(req.From)
	req.To = filepath.Clean(req.To)
	if !validatePath(req.From) || !validatePath(req.To) {
		jsonError(w, "paths must be absolute", http.StatusBadRequest, "invalid_request")
		return
	}

	if err := os.Rename(req.From, req.To); err != nil {
		fsError(w, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// readCapped reads at most limit+1 bytes; over reports that r held more than limit.
func readCapped(r io.Reader, limit int64) (data []byte, over bool, err error) {
	data, err = io.ReadAll(io.LimitReader(r, limit+1))
	return data, int64(len(data)) > limit, err
}
