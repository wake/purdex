package fs

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func renameReq(m *FsModule, from, to string) (code int, errc string) {
	w := postJSON(m.handleRename, map[string]string{"from": from, "to": to})
	if w.Code == 204 {
		return 204, ""
	}
	return w.Code, errCodeOf(w.Body.Bytes())
}

func TestRenameNeverOverwrites(t *testing.T) {
	m, dir := setupTestModule(t)
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "mine")
	mustWrite(t, b, "theirs")
	if code, ec := renameReq(m, a, b); code != 409 || ec != "exists" {
		t.Fatalf("%d %s", code, ec)
	}
	if mustRead(t, a) != "mine" || mustRead(t, b) != "theirs" {
		t.Fatal("a file changed")
	}
}

func TestRenameOntoEmptyDirectoryIsRefused(t *testing.T) {
	m, dir := setupTestModule(t)
	a, d := filepath.Join(dir, "a"), filepath.Join(dir, "d")
	mustWrite(t, a, "mine")
	os.Mkdir(d, 0o755)
	if code, ec := renameReq(m, a, d); code != 409 || ec != "exists" {
		t.Fatalf("%d %s", code, ec)
	}
	if mustRead(t, a) != "mine" {
		t.Fatal("source changed")
	}
}

func TestRenameMovesFileAndDirectory(t *testing.T) {
	m, dir := setupTestModule(t)
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "x")
	if code, _ := renameReq(m, a, b); code != 204 || mustRead(t, b) != "x" {
		t.Fatalf("file: %d", code)
	}
	d1, d2 := filepath.Join(dir, "d1"), filepath.Join(dir, "d2")
	os.Mkdir(d1, 0o755)
	mustWrite(t, filepath.Join(d1, "in"), "y")
	if code, _ := renameReq(m, d1, d2); code != 204 || mustRead(t, filepath.Join(d2, "in")) != "y" {
		t.Fatalf("dir: %d", code)
	}
}

func TestRenameSamePath(t *testing.T) {
	m, dir := setupTestModule(t)
	a := filepath.Join(dir, "a")
	mustWrite(t, a, "x")
	if code, _ := renameReq(m, a, a); code != 204 {
		t.Fatalf("existing: %d", code)
	}
	if code, ec := renameReq(m, a+"x", a+"x"); code != 404 || ec != "not_found" {
		t.Fatalf("missing: %d %s", code, ec)
	}
}

func TestRenameChangingOnlyTheCase(t *testing.T) {
	m, dir := setupTestModule(t)
	mustWrite(t, filepath.Join(dir, "note.txt"), "x")
	if code, ec := renameReq(m, filepath.Join(dir, "note.txt"), filepath.Join(dir, "Note.txt")); code != 204 {
		t.Fatalf("%d %s", code, ec)
	}
	es, _ := os.ReadDir(dir)
	if len(es) != 1 || es[0].Name() != "Note.txt" {
		t.Fatalf("%v", es)
	}
}

func TestRenameMovesTheLinkItself(t *testing.T) {
	m, dir := setupTestModule(t)
	target, l1, l2 := filepath.Join(dir, "target"), filepath.Join(dir, "l1"), filepath.Join(dir, "l2")
	mustWrite(t, target, "x")
	os.Symlink("target", l1)
	if code, ec := renameReq(m, l1, l2); code != 204 {
		t.Fatalf("%d %s", code, ec)
	}
	if fi, err := os.Lstat(l2); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("not a link: %v", err)
	}
	if _, err := os.Lstat(l1); !os.IsNotExist(err) || mustRead(t, target) != "x" {
		t.Fatal("target or old link wrong")
	}
}

func TestRenameWithoutExclusiveSupportMovesFile(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.renameExcl = func(string, string) error { return syscall.EOPNOTSUPP }
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "x")
	if code, ec := renameReq(m, a, b); code != 204 || mustRead(t, b) != "x" {
		t.Fatalf("%d %s", code, ec)
	}
	if _, err := os.Lstat(a); !os.IsNotExist(err) {
		t.Fatal("source still there")
	}
}

func TestRenameWithoutExclusiveSupportKeepsExistingTarget(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.renameExcl = func(string, string) error { return syscall.EOPNOTSUPP }
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "mine")
	mustWrite(t, b, "theirs")
	if code, ec := renameReq(m, a, b); code != 409 || ec != "exists" || mustRead(t, b) != "theirs" || mustRead(t, a) != "mine" {
		t.Fatalf("%d %s", code, ec)
	}
}

// The target shows up after the module looked and before the move; link(2) still refuses to replace it.
func TestRenameTargetAppearingMeanwhileIsKept(t *testing.T) {
	m, dir := setupTestModule(t)
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "mine")
	m.ops.renameExcl = func(string, string) error {
		mustWrite(t, b, "theirs")
		return syscall.EOPNOTSUPP
	}
	if code, ec := renameReq(m, a, b); code != 409 || ec != "exists" || mustRead(t, b) != "theirs" || mustRead(t, a) != "mine" {
		t.Fatalf("%d %s", code, ec)
	}
}

func TestRenameDirectoryWithoutExclusiveSupportIsRefusedClearly(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.renameExcl = func(string, string) error { return syscall.EOPNOTSUPP }
	d1, d2 := filepath.Join(dir, "d1"), filepath.Join(dir, "d2")
	os.Mkdir(d1, 0o755)
	w := postJSON(m.handleRename, map[string]string{"from": d1, "to": d2})
	if w.Code != 500 || !bytesContain(w.Body.Bytes(), "not supported") {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if _, err := os.Stat(d1); err != nil {
		t.Fatal("directory moved")
	}
	if _, err := os.Stat(d2); !os.IsNotExist(err) {
		t.Fatal("target created")
	}
}

func TestRenameWithoutLinkEitherIsRefusedAndKeepsSource(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, a, "x")
	if code, _ := renameReq(m, a, b); code != 500 {
		t.Fatalf("%d", code)
	}
	if mustRead(t, a) != "x" {
		t.Fatal("source lost")
	}
	if _, err := os.Lstat(b); !os.IsNotExist(err) {
		t.Fatal("target created")
	}
}

// Another process saves a new file over the source right after the link: both contents must survive.
func TestRenameKeepsASourceReplacedAfterTheLink(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.renameExcl = func(string, string) error { return syscall.EOPNOTSUPP }
	from, to := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, from, "first")
	m.ops.linkFile = func(f, g string) error {
		if err := os.Link(f, g); err != nil {
			return err
		}
		mustWrite(t, f+".tmp", "second")
		return os.Rename(f+".tmp", f)
	}
	if code, _ := renameReq(m, from, to); code == 204 {
		t.Fatal("reported a clean rename")
	}
	if mustRead(t, from) != "second" || mustRead(t, to) != "first" {
		t.Fatal("a file was lost")
	}
}

func TestRenamesToTheSameTargetOnlyOneWins(t *testing.T) {
	m, dir := setupTestModule(t)
	target := filepath.Join(dir, "target")
	codes := make([]int, 6)
	var wg sync.WaitGroup
	for i := range codes {
		src := filepath.Join(dir, string(rune('a'+i)))
		mustWrite(t, src, "from "+src)
		wg.Add(1)
		go func() { defer wg.Done(); codes[i], _ = renameReq(m, src, target) }()
	}
	wg.Wait()
	won := 0
	for _, code := range codes {
		if code == 204 {
			won++
		}
	}
	if won != 1 {
		t.Fatalf("%v", codes)
	}
}

// Opposite orders must take the two path locks in one order, or these two would wait on each other forever.
func TestCrossRenamesDoNotDeadlock(t *testing.T) {
	m, dir := setupTestModule(t)
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	done := make(chan struct{})
	go func() {
		var wg sync.WaitGroup
		for range 200 {
			for _, pair := range [][2]string{{a, b}, {b, a}} {
				wg.Add(1)
				go func() { defer wg.Done(); renameReq(m, pair[0], pair[1]) }()
			}
		}
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("deadlock")
	}
}

func TestLockPathsTakesASingleLockForTheSameFile(t *testing.T) {
	m, dir := setupTestModule(t)
	real := filepath.Join(dir, "real")
	os.Mkdir(real, 0o755)
	os.Symlink(real, filepath.Join(dir, "alias"))
	done := make(chan struct{})
	go func() {
		m.lockPaths(filepath.Join(real, "f"), filepath.Join(dir, "alias", "f"))()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("locked the same key twice")
	}
}
func errCodeOf(body []byte) string {
	var r struct{ Code string }
	json.Unmarshal(body, &r)
	return r.Code
}

func bytesContain(b []byte, s string) bool { return strings.Contains(string(b), s) }

func TestRenameFolderIntoItselfSaysSo(t *testing.T) {
	m, dir := setupTestModule(t)
	d := filepath.Join(dir, "d")
	os.MkdirAll(filepath.Join(d, "sub"), 0o755)
	for _, to := range []string{filepath.Join(d, "x"), filepath.Join(d, "sub", "x")} {
		w := postJSON(m.handleRename, map[string]string{"from": d, "to": to})
		if w.Code != 400 || errCodeOf(w.Body.Bytes()) != "invalid_request" || !strings.Contains(w.Body.String(), "itself") {
			t.Fatalf("%s: %d %s", to, w.Code, w.Body)
		}
	}
	if _, err := os.Stat(filepath.Join(d, "sub")); err != nil {
		t.Fatal("folder changed")
	}
}

// A sibling whose name merely starts with the folder's name is not inside it.
func TestRenameFolderToSiblingWithSamePrefixWorks(t *testing.T) {
	m, dir := setupTestModule(t)
	os.Mkdir(filepath.Join(dir, "d"), 0o755)
	if code, ec := renameReq(m, filepath.Join(dir, "d"), filepath.Join(dir, "d2")); code != 204 {
		t.Fatalf("%d %s", code, ec)
	}
}

// EINVAL from a volume that cannot rename exclusively is still reported as unsupported.
func TestRenameFolderOnUnsupportedVolumeKeepsOldMessage(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.renameExcl = func(string, string) error { return syscall.EINVAL }
	os.Mkdir(filepath.Join(dir, "d"), 0o755)
	if code, ec := renameReq(m, filepath.Join(dir, "d"), filepath.Join(dir, "e")); code != 500 || ec != "io_error" {
		t.Fatalf("%d %s", code, ec)
	}
}
