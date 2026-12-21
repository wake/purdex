package fs

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"time"
)

// postReadWithTimeout runs handleRead in a goroutine so a blocking handler
// fails the test instead of hanging it. A goroutine stuck in open(2) on a FIFO
// is released by unblock (opening the FIFO O_RDWR) so it does not leak.
func postReadWithTimeout(t *testing.T, m *FsModule, path string, unblock func()) *httptest.ResponseRecorder {
	t.Helper()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- postJSON(m.handleRead, map[string]string{"path": path}) }()
	select {
	case w := <-done:
		return w
	case <-time.After(2 * time.Second):
		if unblock != nil {
			unblock()
		}
		t.Fatalf("handleRead blocked on %s (>2s)", path)
		return nil
	}
}

func unblockFifo(path string) func() {
	return func() {
		if f, err := os.OpenFile(path, os.O_RDWR, 0); err == nil {
			f.Close()
		}
	}
}

func TestHandleReadRejectsFifo(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	w := postReadWithTimeout(t, m, p, unblockFifo(p))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleReadRejectsSymlinkToFifo(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	link := filepath.Join(dir, "pic.png")
	if err := os.Symlink(p, link); err != nil {
		t.Fatal(err)
	}
	w := postReadWithTimeout(t, m, link, unblockFifo(p))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleReadRejectsCharDevice(t *testing.T) {
	m, _ := setupTestModule(t)
	w := postReadWithTimeout(t, m, "/dev/null", nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

func TestHandleReadRegularEmptyMissingRelative(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(p, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	w := postReadWithTimeout(t, m, p, nil)
	if w.Code != http.StatusOK || w.Body.String() != "hello" {
		t.Fatalf("regular: %d %q", w.Code, w.Body.String())
	}
	e := filepath.Join(dir, "empty")
	if err := os.WriteFile(e, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	w = postReadWithTimeout(t, m, e, nil)
	if w.Code != http.StatusOK || w.Body.Len() != 0 {
		t.Fatalf("empty: %d %q", w.Code, w.Body.String())
	}
	w = postReadWithTimeout(t, m, filepath.Join(dir, "nope"), nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("missing: %d", w.Code)
	}
	w = postReadWithTimeout(t, m, "relative/x", nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("relative: %d", w.Code)
	}
}

func TestHandleWriteRejectsNonRegularTargets(t *testing.T) {
	m, dir := setupTestModule(t)
	fifo := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link-to-pipe")
	os.Symlink(fifo, link)
	cases := []struct{ name, path, code string }{
		{"directory", dir, "is_directory"},
		{"fifo", fifo, "not_regular"},
		{"symlink to fifo", link, "not_regular"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- postJSON(m.handleWrite, map[string]string{"path": c.path, "content": "eA=="}) }()
			select {
			case w := <-done:
				if code, _ := decodeErr(t, w); w.Code != http.StatusBadRequest || code != c.code {
					t.Fatalf("got %d %s", w.Code, code)
				}
			case <-time.After(2 * time.Second):
				unblockFifo(fifo)()
				t.Fatal("handleWrite blocked (>2s)")
			}
		})
	}
	if w := postJSON(m.handleWrite, map[string]string{"path": filepath.Join(dir, "new.txt"), "content": "eA=="}); w.Code != http.StatusNoContent {
		t.Fatalf("new file must still be created, got %d", w.Code)
	}
}

func TestHandleWriteFifoWithReaderWritesNothing(t *testing.T) {
	m, dir := setupTestModule(t)
	fifo := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	rd, err := os.OpenFile(fifo, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer rd.Close()
	w := postJSON(m.handleWrite, map[string]string{"path": fifo, "content": "eA=="})
	if code, _ := decodeErr(t, w); w.Code != http.StatusBadRequest || code != "not_regular" {
		t.Fatalf("got %d %s", w.Code, code)
	}
	if n, _ := rd.Read(make([]byte, 8)); n != 0 {
		t.Fatalf("reader received %d bytes", n)
	}
}

func TestHandleWriteOverwriteKeepsModeAndLeavesNoTail(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	os.WriteFile(p, []byte("long old content"), 0o600)
	os.Chmod(p, 0o600)
	w := postJSON(m.handleWrite, map[string]string{"path": p, "content": base64.StdEncoding.EncodeToString([]byte("new"))})
	if w.Code != http.StatusNoContent {
		t.Fatalf("got %d", w.Code)
	}
	if b, _ := os.ReadFile(p); string(b) != "new" {
		t.Fatalf("content %q", b)
	}
	if info, _ := os.Stat(p); info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode().Perm())
	}
}

func TestReadCapped(t *testing.T) {
	b, over, err := readCapped(strings.NewReader("0123456789"), 8)
	if err != nil || !over || len(b) != 9 {
		t.Fatalf("over: %q %v %v", b, over, err)
	}
	b, over, err = readCapped(strings.NewReader("01234567"), 8)
	if err != nil || over || string(b) != "01234567" {
		t.Fatalf("exact: %q %v %v", b, over, err)
	}
	if _, _, err = readCapped(iotest.ErrReader(syscall.EIO), 8); err == nil {
		t.Fatal("read error must surface")
	}
}
