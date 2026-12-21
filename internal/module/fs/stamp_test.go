package fs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReadCarriesShaAndStamp(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte("hello"), 0o644)
	w := postJSON(m.handleRead, map[string]any{"path": p})
	sum := sha256.Sum256([]byte("hello"))
	if got := w.Header().Get("X-Pdx-File-Sha256"); got != hex.EncodeToString(sum[:]) {
		t.Fatalf("sha header = %q", got)
	}
	st := postJSON(m.handleStat, map[string]any{"path": p})
	var sr struct{ Stamp string }
	json.Unmarshal(st.Body.Bytes(), &sr)
	if sr.Stamp == "" || w.Header().Get("X-Pdx-File-Stamp") != sr.Stamp {
		t.Fatalf("read stamp %q != stat stamp %q", w.Header().Get("X-Pdx-File-Stamp"), sr.Stamp)
	}
}

func TestReadHeadAndFullHaveNoBaselineHeaders(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte("hello"), 0o644)
	for _, k := range []string{"head", "full"} {
		w := postJSON(m.handleRead, map[string]any{"path": p, k: true})
		if w.Header().Get("X-Pdx-File-Sha256") != "" || w.Header().Get("X-Pdx-File-Stamp") != "" {
			t.Fatalf("%s mode must not carry baseline headers", k)
		}
	}
}

func TestStampChangesWithMtimeAndSize(t *testing.T) {
	_, dir := setupTestModule(t)
	p := filepath.Join(dir, "a.txt")
	os.WriteFile(p, []byte("x"), 0o644)
	fi, _ := os.Stat(p)
	s1 := stampOf(fi)
	os.Chtimes(p, time.Now(), time.Now().Add(time.Hour))
	fi, _ = os.Stat(p)
	if stampOf(fi) == s1 {
		t.Fatal("stamp must change with mtime")
	}
	os.WriteFile(p, []byte("xy"), 0o644)
	fi, _ = os.Stat(p)
	if s2 := stampOf(fi); s2 == s1 {
		t.Fatal("stamp must change with size")
	}
}
