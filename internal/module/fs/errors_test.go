package fs

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestFsErrorCode(t *testing.T) {
	cases := []struct {
		err    error
		code   string
		status int
	}{
		{fs.ErrNotExist, "not_found", 404},
		{syscall.ENOENT, "not_found", 404},
		{syscall.ENOTDIR, "not_found", 404},
		{fs.ErrPermission, "permission_denied", 403},
		{syscall.EACCES, "permission_denied", 403},
		{syscall.EPERM, "permission_denied", 403},
		{fs.ErrExist, "exists", 409},
		{syscall.ENOTEMPTY, "exists", 409},
		{syscall.EISDIR, "is_directory", 400},
		{syscall.ENXIO, "not_regular", 400},
		{syscall.EOPNOTSUPP, "not_regular", 400},
		{syscall.ENOSPC, "no_space", 507},
		{syscall.EDQUOT, "no_space", 507},
		{&http.MaxBytesError{Limit: 1}, "too_large", 413},
		{errors.New("boom"), "io_error", 500},
		{fmt.Errorf("wrapped: %w", &os.PathError{Op: "open", Path: "/x", Err: syscall.ENOENT}), "not_found", 404},
	}
	for _, c := range cases {
		code, status := fsErrorCode(c.err)
		if code != c.code || status != c.status {
			t.Errorf("%v: got %s/%d, want %s/%d", c.err, code, status, c.code, c.status)
		}
	}
}

func decodeErr(t *testing.T, w *httptest.ResponseRecorder) (code, msg string) {
	t.Helper()
	var body struct{ Error, Code string }
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode %q: %v", w.Body.String(), err)
	}
	if body.Error == "" {
		t.Errorf("error field must stay populated: %s", w.Body.String())
	}
	return body.Code, body.Error
}

func TestHandleErrorsCarryCode(t *testing.T) {
	m, dir := setupTestModule(t)

	t.Run("list a file is not_directory", func(t *testing.T) {
		f := filepath.Join(dir, "f.txt")
		os.WriteFile(f, []byte("x"), 0o644)
		w := postJSON(m.handleList, map[string]string{"path": f})
		if c, _ := decodeErr(t, w); w.Code != 400 || c != "not_directory" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("list through a file is not_found", func(t *testing.T) {
		w := postJSON(m.handleList, map[string]string{"path": filepath.Join(dir, "f.txt", "sub")})
		if c, _ := decodeErr(t, w); w.Code != 404 || c != "not_found" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("relative path is invalid_request", func(t *testing.T) {
		w := postJSON(m.handleStat, map[string]string{"path": "rel"})
		if c, _ := decodeErr(t, w); w.Code != 400 || c != "invalid_request" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("read a directory is is_directory", func(t *testing.T) {
		w := postJSON(m.handleRead, map[string]string{"path": dir})
		if c, _ := decodeErr(t, w); w.Code != 400 || c != "is_directory" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("read a missing file is not_found", func(t *testing.T) {
		w := postJSON(m.handleRead, map[string]string{"path": filepath.Join(dir, "nope")})
		if c, _ := decodeErr(t, w); w.Code != 404 || c != "not_found" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("mkdir existing is exists", func(t *testing.T) {
		w := postJSON(m.handleMkdir, map[string]any{"path": dir})
		if c, _ := decodeErr(t, w); w.Code != 409 || c != "exists" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("rename missing source is not_found", func(t *testing.T) {
		w := postJSON(m.handleRename, map[string]string{"from": filepath.Join(dir, "nope"), "to": filepath.Join(dir, "x")})
		if c, _ := decodeErr(t, w); w.Code != 404 || c != "not_found" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("oversized write body is too_large", func(t *testing.T) {
		body := make([]byte, maxWriteSize+1024)
		for i := range body {
			body[i] = 'A'
		}
		req := httptest.NewRequest("POST", "/", strings.NewReader(`{"path":"/x","content":"`+string(body)+`"}`))
		w := httptest.NewRecorder()
		m.handleWrite(w, req)
		if c, _ := decodeErr(t, w); w.Code != 413 || c != "too_large" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("malformed body is invalid_request", func(t *testing.T) {
		w := httptest.NewRecorder()
		m.handleList(w, httptest.NewRequest("POST", "/", strings.NewReader("{")))
		if c, _ := decodeErr(t, w); w.Code != 400 || c != "invalid_request" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("shallow recursive delete is permission_denied", func(t *testing.T) {
		w := postJSON(m.handleDelete, map[string]any{"path": "/tmp", "recursive": true})
		if c, _ := decodeErr(t, w); w.Code != 403 || c != "permission_denied" {
			t.Fatalf("got %d %s", w.Code, c)
		}
	})
	t.Run("unreadable dir is permission_denied", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses permissions")
		}
		d := filepath.Join(dir, "locked")
		os.Mkdir(d, 0o755)
		os.WriteFile(filepath.Join(d, "a"), []byte("x"), 0o644)
		os.Chmod(d, 0)
		defer os.Chmod(d, 0o755)
		for name, h := range map[string]http.HandlerFunc{"list": m.handleList, "stat": m.handleStat} {
			p := d
			if name == "stat" {
				p = filepath.Join(d, "a")
			}
			w := postJSON(h, map[string]string{"path": p})
			if c, _ := decodeErr(t, w); w.Code != 403 || c != "permission_denied" {
				t.Fatalf("%s: got %d %s", name, w.Code, c)
			}
		}
	})
}
