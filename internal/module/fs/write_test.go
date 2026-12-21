package fs

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func shaHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// writeReq posts a write; expect is nil, {"sha256":..} or {"missing":true}.
func writeReq(m *FsModule, path, content string, expect any) *httptest.ResponseRecorder {
	body := map[string]any{"path": path, "content": base64.StdEncoding.EncodeToString([]byte(content))}
	if expect != nil {
		body["expect"] = expect
	}
	return postJSON(m.handleWrite, body)
}

func errCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var r struct{ Code string }
	json.Unmarshal(w.Body.Bytes(), &r)
	return r.Code
}

func mustRead(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestWriteReturnsBody(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	w := writeReq(m, p, "hello", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("code %d: %s", w.Code, w.Body)
	}
	var r struct {
		Size   int64
		Mtime  int64
		Stamp  string
		Sha256 string
	}
	json.Unmarshal(w.Body.Bytes(), &r)
	fi, _ := os.Stat(p)
	if r.Size != 5 || r.Sha256 != shaHex("hello") || r.Stamp != stampOf(fi) || r.Mtime != fi.ModTime().UnixMilli() {
		t.Fatalf("body = %+v", r)
	}
}

func TestWriteExpect(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte("v1"), 0o644)
	sha := func(s string) map[string]any { return map[string]any{"sha256": s} }

	if w := writeReq(m, p, "v2", sha(shaHex("zzz"))); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("mismatch: %d %s", w.Code, w.Body)
	}
	if mustRead(t, p) != "v1" {
		t.Fatal("changed must not write")
	}
	if w := writeReq(m, p, "v2", sha(shaHex("v1"))); w.Code != 200 || mustRead(t, p) != "v2" {
		t.Fatalf("match: %d", w.Code)
	}
	// retry whose first attempt already landed: disk already holds the new content
	old, _ := os.Stat(p)
	if w := writeReq(m, p, "v2", sha(shaHex("v1"))); w.Code != 200 {
		t.Fatalf("idempotent retry: %d %s", w.Code, w.Body)
	}
	if cur, _ := os.Stat(p); stampOf(cur) != stampOf(old) {
		t.Fatal("equal content must not be rewritten")
	}
	if w := writeReq(m, filepath.Join(dir, "gone"), "x", sha(shaHex("v1"))); w.Code != 409 || errCode(t, w) != "missing" {
		t.Fatalf("missing: %d %s", w.Code, w.Body)
	}
}

func TestWriteExpectMissing(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "n.txt")
	miss := map[string]any{"missing": true}
	if w := writeReq(m, p, "new", miss); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	if w := writeReq(m, p, "other", miss); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("exists: %d %s", w.Code, w.Body)
	}
	if w := writeReq(m, p, "new", miss); w.Code != 200 {
		t.Fatalf("same content: %d", w.Code)
	}
}

func TestWriteExpectInvalid(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	for _, e := range []any{map[string]any{}, map[string]any{"sha256": "ab", "missing": true}} {
		if w := writeReq(m, p, "x", e); w.Code != 400 || errCode(t, w) != "invalid_request" {
			t.Fatalf("%v: %d %s", e, w.Code, w.Body)
		}
	}
}

func TestWriteExpectOnDiskTooLargeIsChanged(t *testing.T) {
	m, dir := setupTestModule(t)
	m.maxRead = 8
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte(strings.Repeat("x", 20)), 0o644)
	if w := writeReq(m, p, "y", map[string]any{"sha256": shaHex("x")}); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestWriteThroughSymlinkKeepsLink(t *testing.T) {
	m, dir := setupTestModule(t)
	real := filepath.Join(dir, "real.txt")
	link := filepath.Join(dir, "link.txt")
	os.WriteFile(real, []byte("old"), 0o644)
	os.Symlink("real.txt", link)
	if w := writeReq(m, link, "new", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	if fi, _ := os.Lstat(link); fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("link replaced by a file")
	}
	if mustRead(t, real) != "new" {
		t.Fatal("target not updated")
	}
}

func TestWriteThroughDanglingSymlinkCreatesTarget(t *testing.T) {
	m, dir := setupTestModule(t)
	os.Symlink("later.txt", filepath.Join(dir, "link"))
	if w := writeReq(m, filepath.Join(dir, "link"), "hi", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	if mustRead(t, filepath.Join(dir, "later.txt")) != "hi" {
		t.Fatal("target not created")
	}
}

func TestWriteSymlinkLoop(t *testing.T) {
	m, dir := setupTestModule(t)
	os.Symlink("b", filepath.Join(dir, "a"))
	os.Symlink("a", filepath.Join(dir, "b"))
	if w := writeReq(m, filepath.Join(dir, "a"), "x", nil); w.Code == 200 {
		t.Fatal("loop must fail")
	}
}

func TestWriteCreatesNestedParents(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a", "b", "c", "f.txt")
	if w := writeReq(m, p, "x", nil); w.Code != 200 || mustRead(t, p) != "x" {
		t.Fatal(w.Body)
	}
}

func TestWriteReadOnlyFileStaysDenied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses file modes")
	}
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "ro.txt")
	os.WriteFile(p, []byte("keep"), 0o444)
	w := writeReq(m, p, "new", nil)
	if w.Code != 403 || errCode(t, w) != "permission_denied" || mustRead(t, p) != "keep" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestWriteSameExpectOnlyOneWins(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte("base"), 0o644)
	codes := make([]int, 8)
	var wg sync.WaitGroup
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = writeReq(m, p, "from-"+string(rune('a'+i)), map[string]any{"sha256": shaHex("base")}).Code
		}()
	}
	wg.Wait()
	ok := 0
	for _, c := range codes {
		if c == 200 {
			ok++
		} else if c != 409 {
			t.Fatalf("code %d", c)
		}
	}
	if ok != 1 {
		t.Fatalf("%d writers won, want 1", ok)
	}
}

// The answer to a write is about the file that was written, even when the path already leads somewhere else.
func TestFinishDescribesTheWrittenFile(t *testing.T) {
	dir := t.TempDir()
	p, other := filepath.Join(dir, "a.txt"), filepath.Join(dir, "b.txt")
	mustWrite(t, p, "mine")
	mustWrite(t, other, "theirs")
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := os.Rename(other, p); err != nil {
		t.Fatal(err)
	}

	res, err := finish(f, []byte("mine"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := finish(f, nil); err == nil {
		t.Fatal("a file that cannot be closed cleanly must not report success")
	}
	now, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if res.Size != 4 || res.Stamp == stampOf(now) {
		t.Fatalf("result describes the other file: %+v", res)
	}
}

// Two names for one file (a hard link, or another case on a case-insensitive volume) must not both pass the same expect.
func TestWriteSameExpectThroughAliasesOnlyOneWins(t *testing.T) {
	for _, kind := range []string{"hard link", "case"} {
		t.Run(kind, func(t *testing.T) {
			m, dir := setupTestModule(t)
			base := strings.Repeat("base", 1<<18)
			for round := range 20 {
				p := filepath.Join(dir, fmt.Sprintf("f%d.txt", round))
				alias := filepath.Join(dir, fmt.Sprintf("F%d.TXT", round))
				mustWrite(t, p, base)
				if kind == "hard link" {
					alias = filepath.Join(dir, fmt.Sprintf("link%d.txt", round))
					if err := os.Link(p, alias); err != nil {
						t.Fatal(err)
					}
				} else if _, err := os.Stat(alias); err != nil {
					t.Skip("case-sensitive volume")
				}
				codes := make([]int, 2)
				var wg sync.WaitGroup
				for i, target := range []string{p, alias} {
					wg.Add(1)
					go func() {
						defer wg.Done()
						codes[i] = writeReq(m, target, "from-"+string(rune('a'+i)), map[string]any{"sha256": shaHex(base)}).Code
					}()
				}
				wg.Wait()
				if codes[0]+codes[1] != 200+409 {
					t.Fatalf("round %d: codes %v, want one 200 and one 409", round, codes)
				}
			}
		})
	}
}

func TestWriteWithoutExpectNeedsNoReadPermission(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores permissions")
	}
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "drop.txt")
	mustWrite(t, p, "old content")
	if err := os.Chmod(p, 0o200); err != nil {
		t.Fatal(err)
	}
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatalf("code %d %s", w.Code, w.Body)
	}
	if err := os.Chmod(p, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(p); string(got) != "new" {
		t.Fatalf("content %q", got)
	}
}
