package fs

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// ── test helpers ─────────────────────────────────────────────────────────────

func setupTestModule(t *testing.T) (*FsModule, string) {
	t.Helper()
	m := New()
	m.dataDir = t.TempDir() // in-place overwrite refuses to run without a recovery directory
	return m, t.TempDir()
}

func exists(p string) bool { _, err := os.Lstat(p); return err == nil }

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var b bytes.Buffer
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &b
}

func postJSON(handler http.HandlerFunc, body interface{}) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	req := httptest.NewRequest("POST", "/", bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	handler(w, req)
	return w
}

func decodeListResponse(t *testing.T, w *httptest.ResponseRecorder) struct {
	Path    string      `json:"path"`
	Entries []fileEntry `json:"entries"`
} {
	t.Helper()
	var resp struct {
		Path    string      `json:"path"`
		Entries []fileEntry `json:"entries"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	return resp
}

// ── tests ─────────────────────────────────────────────────────────────────────

func TestModuleMetadata(t *testing.T) {
	m := New()

	if got := m.Name(); got != "fs" {
		t.Fatalf("Name() = %q, want %q", got, "fs")
	}

	deps := m.Dependencies()
	found := false
	for _, d := range deps {
		if d == "session" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("Dependencies() = %v, want to include %q", deps, "session")
	}
}

func TestHandleList(t *testing.T) {
	m, dir := setupTestModule(t)

	if err := os.Mkdir(filepath.Join(dir, "alpha"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "beta"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "c.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleList, map[string]string{"path": dir})

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	resp := decodeListResponse(t, w)

	if resp.Path != dir {
		t.Fatalf("expected path %q, got %q", dir, resp.Path)
	}

	if len(resp.Entries) != 4 {
		t.Fatalf("expected 4 entries, got %d", len(resp.Entries))
	}

	expected := []struct {
		name  string
		isDir bool
		size  int64
	}{
		{name: "alpha", isDir: true},
		{name: "beta", isDir: true},
		{name: "a.txt", isDir: false, size: 3},
		{name: "c.txt", isDir: false, size: 5},
	}

	for i, want := range expected {
		got := resp.Entries[i]
		if got.Name != want.name {
			t.Fatalf("entries[%d].Name = %q, want %q", i, got.Name, want.name)
		}
		if got.IsDir != want.isDir {
			t.Fatalf("entries[%d].IsDir = %v, want %v", i, got.IsDir, want.isDir)
		}
		if !want.isDir && got.Size != want.size {
			t.Fatalf("entries[%d].Size = %d, want %d", i, got.Size, want.size)
		}
	}
}

func TestHandleListRejectsMissingPath(t *testing.T) {
	m, _ := setupTestModule(t)

	w := postJSON(m.handleList, map[string]string{})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", w.Code)
	}
}

func TestHandleListRejectsRelativePath(t *testing.T) {
	m, _ := setupTestModule(t)

	w := postJSON(m.handleList, map[string]string{"path": "relative/path"})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", w.Code)
	}
}

func TestHandleListNotFound(t *testing.T) {
	m, _ := setupTestModule(t)
	missing := filepath.Join(t.TempDir(), "missing")

	w := postJSON(m.handleList, map[string]string{"path": missing})

	if w.Code != http.StatusNotFound {
		t.Fatalf("expected 404, got %d", w.Code)
	}
}

func TestHandleListSkipsHiddenFiles(t *testing.T) {
	m, dir := setupTestModule(t)

	if err := os.WriteFile(filepath.Join(dir, "visible.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".hidden"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".config"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleList, map[string]string{"path": dir})

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	resp := decodeListResponse(t, w)

	if len(resp.Entries) != 1 {
		t.Fatalf("expected 1 entry (hidden skipped), got %d", len(resp.Entries))
	}
	if resp.Entries[0].Name != "visible.txt" {
		t.Errorf("expected 'visible.txt', got %q", resp.Entries[0].Name)
	}
}

func TestHandleListEmptyDirReturnsArray(t *testing.T) {
	m, dir := setupTestModule(t)

	w := postJSON(m.handleList, map[string]string{"path": dir})

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("failed to decode raw response: %v", err)
	}
	if got := string(raw["entries"]); got != "[]" {
		t.Fatalf("entries = %s, want []", got)
	}
}

func TestHandleListPathIsFileReturnsNotDirectory(t *testing.T) {
	m, dir := setupTestModule(t)
	filePath := filepath.Join(dir, "somefile.txt")
	if err := os.WriteFile(filePath, []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleList, map[string]string{"path": filePath})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", w.Code)
	}
}

func TestHandleListBrokenSymlinkDoesNotCrash(t *testing.T) {
	m, dir := setupTestModule(t)
	if err := os.WriteFile(filepath.Join(dir, "normal.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "missing-target"), filepath.Join(dir, "broken_link")); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleList, map[string]string{"path": dir})

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	resp := decodeListResponse(t, w)
	if len(resp.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(resp.Entries))
	}
	found := map[string]bool{}
	for _, entry := range resp.Entries {
		found[entry.Name] = true
	}
	if !found["normal.txt"] {
		t.Fatal("expected normal.txt to remain listed")
	}
	if !found["broken_link"] {
		t.Fatal("expected broken_link to remain listed")
	}
}

func TestHandleStat(t *testing.T) {
	m, dir := setupTestModule(t)

	content := []byte("test content")
	filePath := filepath.Join(dir, "stat-test.txt")
	if err := os.WriteFile(filePath, content, 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleStat, map[string]string{"path": filePath})

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp struct {
		Size        int64 `json:"size"`
		Mtime       int64 `json:"mtime"`
		IsDirectory bool  `json:"isDirectory"`
		IsFile      bool  `json:"isFile"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}

	if resp.Size != int64(len(content)) {
		t.Errorf("expected size %d, got %d", len(content), resp.Size)
	}
	if !resp.IsFile {
		t.Error("expected isFile to be true")
	}
	if resp.IsDirectory {
		t.Error("expected isDirectory to be false")
	}
	if resp.Mtime == 0 {
		t.Error("expected non-zero mtime")
	}
}

func TestHandleReadWrite(t *testing.T) {
	m, dir := setupTestModule(t)

	filePath := filepath.Join(dir, "rw-test.txt")
	originalContent := "hello, purdex"
	encoded := base64.StdEncoding.EncodeToString([]byte(originalContent))

	// Write
	ww := postJSON(m.handleWrite, map[string]string{
		"path":    filePath,
		"content": encoded,
	})
	if ww.Code != http.StatusOK {
		t.Fatalf("write: expected 200, got %d: %s", ww.Code, ww.Body.String())
	}

	// Read back
	wr := postJSON(m.handleRead, map[string]string{"path": filePath})
	if wr.Code != http.StatusOK {
		t.Fatalf("read: expected 200, got %d: %s", wr.Code, wr.Body.String())
	}

	if got := wr.Body.String(); got != originalContent {
		t.Errorf("read content mismatch: expected %q, got %q", originalContent, got)
	}
}

func TestHandleDelete(t *testing.T) {
	m, dir := setupTestModule(t)

	filePath := filepath.Join(dir, "to-delete.txt")
	if err := os.WriteFile(filePath, []byte("bye"), 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleDelete, map[string]string{"path": filePath})
	if w.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d: %s", w.Code, w.Body.String())
	}

	if _, err := os.Stat(filePath); !os.IsNotExist(err) {
		t.Error("expected file to be deleted, but it still exists")
	}
}

func TestHandleRename(t *testing.T) {
	m, dir := setupTestModule(t)

	srcPath := filepath.Join(dir, "original.txt")
	dstPath := filepath.Join(dir, "renamed.txt")
	content := []byte("rename me")
	if err := os.WriteFile(srcPath, content, 0o644); err != nil {
		t.Fatal(err)
	}

	w := postJSON(m.handleRename, map[string]string{
		"from": srcPath,
		"to":   dstPath,
	})
	if w.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d: %s", w.Code, w.Body.String())
	}

	if _, err := os.Stat(srcPath); !os.IsNotExist(err) {
		t.Error("expected original file to be gone after rename")
	}

	got, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatalf("failed to read renamed file: %v", err)
	}
	if string(got) != string(content) {
		t.Errorf("renamed file content mismatch: expected %q, got %q", content, got)
	}
}

func TestHandleMkdir(t *testing.T) {
	m, dir := setupTestModule(t)

	newDir := filepath.Join(dir, "new-directory")

	w := postJSON(m.handleMkdir, map[string]interface{}{
		"path":      newDir,
		"recursive": false,
	})
	if w.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d: %s", w.Code, w.Body.String())
	}

	info, err := os.Stat(newDir)
	if err != nil {
		t.Fatalf("expected directory to exist: %v", err)
	}
	if !info.IsDir() {
		t.Error("expected created path to be a directory")
	}
}

func TestHandleReadRejectsLargeFile(t *testing.T) {
	m, dir := setupTestModule(t)

	filePath := filepath.Join(dir, "large.bin")
	// Create a file just over 10 MB
	f, err := os.Create(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(11 << 20); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()

	w := postJSON(m.handleRead, map[string]string{"path": filePath})
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleReadRejectsDirectory(t *testing.T) {
	m, dir := setupTestModule(t)

	w := postJSON(m.handleRead, map[string]string{"path": dir})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleDeleteRejectsShallowRecursive(t *testing.T) {
	m, _ := setupTestModule(t)

	w := postJSON(m.handleDelete, map[string]interface{}{
		"path":      "/tmp",
		"recursive": true,
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleListShowHidden(t *testing.T) {
	m, dir := setupTestModule(t)
	for _, n := range []string{".env", "a.txt"} {
		os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644)
	}
	os.Mkdir(filepath.Join(dir, ".git"), 0o755)

	names := func(body map[string]any) []string {
		var out []string
		for _, e := range decodeListResponse(t, postJSON(m.handleList, body)).Entries {
			out = append(out, e.Name)
		}
		return out
	}
	if got := names(map[string]any{"path": dir}); len(got) != 1 || got[0] != "a.txt" {
		t.Fatalf("default must hide dotfiles, got %v", got)
	}
	got := names(map[string]any{"path": dir, "showHidden": true})
	if len(got) != 3 || got[0] != ".git" || got[1] != ".env" || got[2] != "a.txt" {
		t.Fatalf("showHidden: dirs first then by name, got %v", got)
	}
}

func readBody(t *testing.T, m *FsModule, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	return postJSON(m.handleRead, body)
}

func TestHandleReadHeadAndFull(t *testing.T) {
	m, dir := setupTestModule(t)
	m.maxRead = 8
	p := filepath.Join(dir, "f.bin")
	os.WriteFile(p, []byte("0123456789abcdef"), 0o644)

	if w := readBody(t, m, map[string]any{"path": p}); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("default must stay 413, got %d", w.Code)
	}
	if w := readBody(t, m, map[string]any{"path": p, "head": true}); w.Code != 200 || w.Body.String() != "01234567" {
		t.Fatalf("head: got %d %q", w.Code, w.Body.String())
	}
	w := readBody(t, m, map[string]any{"path": p, "full": true})
	if w.Code != 200 || w.Body.String() != "0123456789abcdef" || w.Header().Get("Content-Length") != "16" {
		t.Fatalf("full: got %d %q cl=%q", w.Code, w.Body.String(), w.Header().Get("Content-Length"))
	}
	w = readBody(t, m, map[string]any{"path": p, "head": true, "full": true})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("head+full must be 400, got %d", w.Code)
	}
	if c, _ := decodeErr(t, w); c != "invalid_request" {
		t.Fatalf("code %s", c)
	}
}

func TestHandleWriteLimitMatchesRead(t *testing.T) {
	m, dir := setupTestModule(t)
	m.maxRead = 8
	write := func(n int) *httptest.ResponseRecorder {
		return postJSON(m.handleWrite, map[string]string{
			"path":    filepath.Join(dir, "w.bin"),
			"content": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), n)),
		})
	}
	if w := write(8); w.Code != http.StatusOK {
		t.Fatalf("exactly the limit: got %d", w.Code)
	}
	w := write(9)
	if c, _ := decodeErr(t, w); w.Code != http.StatusRequestEntityTooLarge || c != "too_large" {
		t.Fatalf("one byte over: got %d %s", w.Code, c)
	}
}
