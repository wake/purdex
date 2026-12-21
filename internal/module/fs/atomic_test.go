package fs

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func inoOf(t *testing.T, p string) uint64 {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return sysOf(fi).ino
}

func noTempLeft(t *testing.T, dir string) {
	t.Helper()
	es, _ := os.ReadDir(dir)
	for _, e := range es {
		if strings.HasPrefix(e.Name(), ".pdx-") {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
}

func noExclusiveMove(m *FsModule) {
	m.ops.renameExcl = func(string, string) error { return syscall.EOPNOTSUPP }
	m.ops.linkFile = func(string, string) error { return syscall.EOPNOTSUPP }
}

func TestWriteIsAtomicAndKeepsMode(t *testing.T) {
	m, dir := setupTestModule(t)
	for _, mode := range []os.FileMode{0o600, 0o755} {
		p := filepath.Join(dir, "f"+mode.String())
		mustWrite(t, p, "old")
		os.Chmod(p, mode)
		before := inoOf(t, p)
		if w := writeReq(m, p, "new", nil); w.Code != 200 {
			t.Fatal(w.Body)
		}
		fi, _ := os.Stat(p)
		if fi.Mode().Perm() != mode || mustRead(t, p) != "new" {
			t.Fatalf("mode %v content %q", fi.Mode(), mustRead(t, p))
		}
		if inoOf(t, p) == before {
			t.Fatal("expected a replaced inode (temp + rename)")
		}
	}
	noTempLeft(t, dir)
}

// The answer is about the file now at the path, whose ctime the rename just changed.
func TestAtomicWriteResultMatchesPathAfterRename(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	w := writeReq(m, p, "new", nil)
	var r writeResult
	mustDecode(t, w, &r)
	fi, _ := os.Stat(p)
	if r.Stamp != stampOf(fi) || r.Size != 3 || r.Sha256 != sha256Hex([]byte("new")) {
		t.Fatalf("%+v vs %s", r, stampOf(fi))
	}
}

func TestCreateNewFileMode(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "new.txt")
	if w := writeReq(m, p, "x", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	fi, _ := os.Stat(p)
	if fi.Mode().Perm()&^0o644 != 0 || fi.Mode().Perm()&0o600 != 0o600 {
		t.Fatalf("mode %v", fi.Mode())
	}
	noTempLeft(t, dir)
}

func TestWriteKeepsXattr(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "x.txt")
	mustWrite(t, p, "old")
	name := "user.pdx-test"
	if runtime.GOOS == "darwin" {
		name = "com.pdx.test"
	}
	if err := unix.Setxattr(p, name, []byte("v"), 0); err != nil {
		t.Skipf("xattr unsupported here: %v", err)
	}
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	buf := make([]byte, 8)
	n, err := unix.Getxattr(p, name, buf)
	if err != nil || string(buf[:n]) != "v" {
		t.Fatalf("xattr lost: %v %q", err, buf[:n])
	}
}

func setACL(t *testing.T, p, rule string) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("ACL check uses chmod +a / ls -le")
	}
	if out, err := exec.Command("chmod", "+a", rule, p).CombinedOutput(); err != nil {
		t.Skipf("cannot set ACL here: %v %s", err, out)
	}
	// a deny-delete ACL would stop TempDir cleanup, on the file and on any clone of it
	t.Cleanup(func() {
		es, _ := os.ReadDir(filepath.Dir(p))
		for _, e := range es {
			exec.Command("chmod", "-N", filepath.Join(filepath.Dir(p), e.Name())).Run()
		}
	})
}

func TestWriteKeepsACL(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "acl.txt")
	mustWrite(t, p, "old")
	setACL(t, p, "everyone allow read")
	before := inoOf(t, p)
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	out, err := exec.Command("ls", "-le", p).CombinedOutput()
	if err != nil || !strings.Contains(string(out), "allow read") {
		t.Fatalf("ACL lost: %v %s", err, out)
	}
	if inoOf(t, p) == before {
		t.Fatal("expected the atomic path")
	}
}

// Replacing the file needs delete permission on it, writing it does not.
func TestDenyDeleteACLFallsBackToInPlace(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "acl.txt")
	mustWrite(t, p, "old")
	setACL(t, p, "everyone deny delete")
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	noTempLeft(t, dir) // a clone would carry the same ACL and could not be removed
}

func TestAttrCopyFailureFallsBackToInPlace(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.cloneFile = func(string, string) error { return errors.New("no clone") }
	m.ops.copyAttrs = func(_, _ *os.File) error { return errors.New("boom") }
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	before := inoOf(t, p)
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatal(w.Body)
	}
	if inoOf(t, p) != before {
		t.Fatal("expected in-place overwrite")
	}
	noTempLeft(t, dir)
}

func TestHardLinkedFileIsOverwrittenInPlace(t *testing.T) {
	m, dir := setupTestModule(t)
	p, q := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	mustWrite(t, p, "old")
	os.Link(p, q)
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	if mustRead(t, q) != "new" || inoOf(t, p) != inoOf(t, q) {
		t.Fatal("hard link must keep sharing the inode")
	}
}

func TestUnwritableDirFallsBackToInPlace(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory modes")
	}
	m, dir := setupTestModule(t)
	sub := filepath.Join(dir, "ro")
	os.Mkdir(sub, 0o755)
	p := filepath.Join(sub, "f")
	mustWrite(t, p, "old")
	os.Chmod(sub, 0o555)
	defer os.Chmod(sub, 0o755)
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatal(w.Body)
	}
}

// Without expect the file is opened write-only, so cloning or copying attributes from it can fail; the write must still land.
func TestUnreadableFileStillSavedWhenAttrsCannotBeCopied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores permissions")
	}
	m, dir := setupTestModule(t)
	m.ops.cloneFile = func(string, string) error { return syscall.EACCES }
	m.ops.copyAttrs = func(_, _ *os.File) error { return syscall.EACCES }
	p := filepath.Join(dir, "drop.txt")
	mustWrite(t, p, "old")
	os.Chmod(p, 0o200)
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	os.Chmod(p, 0o600)
	if mustRead(t, p) != "new" {
		t.Fatal("not written")
	}
}

func TestSwapAbortsWhenTargetReplacedMeanwhile(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	m.ops.beforeCommit = func() error {
		mustWrite(t, p+".other", "theirs")
		return os.Rename(p+".other", p)
	}
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if mustRead(t, p) != "theirs" {
		t.Fatal("their file was overwritten")
	}
	noTempLeft(t, dir)
}

func TestSwapAbortsWhenHardLinkAppearsMeanwhile(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	m.ops.beforeCommit = func() error { return os.Link(p, p+".link") }
	if w := writeReq(m, p, "mine", nil); w.Code != 409 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if mustRead(t, p) != "old" || mustRead(t, p+".link") != "old" {
		t.Fatal("content changed")
	}
	noTempLeft(t, dir)
}

func TestSwapAbortsWhenFileEditedMeanwhile(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("edited by someone"), 0o644) }
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || mustRead(t, p) != "edited by someone" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
}

func TestInPlaceAbortsWhenTargetChangedMeanwhile(t *testing.T) {
	m, dir := setupTestModule(t)
	p, q := filepath.Join(dir, "f"), filepath.Join(dir, "g")
	mustWrite(t, p, "old")
	os.Link(p, q) // forces the in-place path
	m.ops.beforeCommit = func() error {
		mustWrite(t, p+".other", "theirs")
		return os.Rename(p+".other", p)
	}
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if mustRead(t, p) != "theirs" || mustRead(t, q) != "old" {
		t.Fatal("a file was overwritten")
	}
}

func TestInPlaceAbortsWhenFileEditedMeanwhile(t *testing.T) {
	m, dir := setupTestModule(t)
	p, q := filepath.Join(dir, "f"), filepath.Join(dir, "g")
	mustWrite(t, p, "old")
	os.Link(p, q)
	m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("edited by someone"), 0o644) }
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || mustRead(t, p) != "edited by someone" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
}

func TestFailureBeforeSwapLeavesOriginalAndNoTemp(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	m.ops.beforeCommit = func() error { return errors.New("disk fell over") }
	if w := writeReq(m, p, "new", nil); w.Code != 500 {
		t.Fatalf("%d", w.Code)
	}
	if mustRead(t, p) != "old" {
		t.Fatal("original damaged")
	}
	noTempLeft(t, dir)
}

func TestCreateLosesRaceToExistingFile(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("theirs"), 0o644) }
	if w := writeReq(m, p, "mine", map[string]any{"missing": true}); w.Code != 409 || errCode(t, w) != "changed" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if mustRead(t, p) != "theirs" {
		t.Fatal("overwritten")
	}
	noTempLeft(t, dir)
}

// A temp name built from the original name would pass NAME_MAX here.
func TestWriteWithLongestFileName(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, strings.Repeat("n", 255))
	if w := writeReq(m, p, "one", nil); w.Code != 200 || mustRead(t, p) != "one" {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	before := inoOf(t, p)
	if w := writeReq(m, p, "two", nil); w.Code != 200 || mustRead(t, p) != "two" {
		t.Fatalf("replace: %d %s", w.Code, w.Body)
	}
	if inoOf(t, p) == before {
		t.Fatal("expected the atomic path, not an in-place fallback")
	}
	noTempLeft(t, dir)
}

func TestDirectorySyncFailureIsNotASaveFailure(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.syncDir = func(string) error { return errors.New("sync not supported") }
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "old")
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatalf("replace: %d %s", w.Code, w.Body)
	}
	q := filepath.Join(dir, "created")
	if w := writeReq(m, q, "x", nil); w.Code != 200 || mustRead(t, q) != "x" {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
}

func TestCreateWithoutExclusiveMoveWritesTargetDirectly(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	p := filepath.Join(dir, "new.txt")
	w := writeReq(m, p, "hello", map[string]any{"missing": true})
	if w.Code != 200 || mustRead(t, p) != "hello" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var r writeResult
	mustDecode(t, w, &r)
	if fi, _ := os.Stat(p); r.Stamp != stampOf(fi) {
		t.Fatal("result does not describe the file")
	}
	noTempLeft(t, dir)
}

func TestCreateWithoutExclusiveMoveNeverOverwrites(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	p := filepath.Join(dir, "f")
	m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("theirs"), 0o644) }
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || errCode(t, w) != "changed" || mustRead(t, p) != "theirs" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
}

func mustDecode(t *testing.T, w *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.Unmarshal(w.Body.Bytes(), v); err != nil {
		t.Fatal(err)
	}
}

// closeFailing releases the descriptor and then reports a failure, as a network volume does for a lost write.
func closeFailing(f *os.File) error {
	f.Close()
	return errors.New("close: input/output error")
}

// The path may already belong to someone else by then, so a failed direct create never deletes by name.
func TestFailedDirectCreateNeverDeletesAnotherFile(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	p := filepath.Join(dir, "f")
	m.ops.closeFile = func(f *os.File) error {
		if filepath.Base(f.Name()) != "f" { // the temp file
			return f.Close()
		}
		os.Rename(p, p+".moved")
		mustWrite(t, p, "theirs")
		return closeFailing(f)
	}
	if w := writeReq(m, p, "mine", nil); w.Code == 200 {
		t.Fatal("reported success")
	}
	if got := mustRead(t, p); got != "theirs" {
		t.Fatalf("another process's file: %q", got)
	}
}

// link succeeded, so the content is saved; only the temp name could not be removed.
func TestCreateSucceedsWhenOnlyTheTempNameCannotBeRemoved(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	m.ops.linkFile = func(from, to string) error {
		if err := os.Link(from, to); err != nil {
			return err
		}
		os.Remove(from)
		mustWrite(t, filepath.Join(from, "busy"), "") // a non-empty directory cannot be removed
		return nil
	}
	p := filepath.Join(dir, "f")
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

// A file touched between the swap and the answer must not be described as the client's own write.
func TestLandedKeepsTheOldStampWhenTheFileWasTouched(t *testing.T) {
	p := filepath.Join(t.TempDir(), "f")
	mustWrite(t, p, "mine")
	fi, err := os.Lstat(p)
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, p, "theirs!")
	now, _ := os.Lstat(p)
	if got := landed(p, fi, []byte("mine")); got.Stamp == stampOf(now) || got.Size != 4 {
		t.Fatalf("describes the other content: %+v", got)
	}
}

func TestCloseFailureIsNotReportedAsSuccess(t *testing.T) {
	cases := []struct {
		name, disk, content string
		expect              any
		link                bool
	}{
		{"replace", "old", "new", nil, false},
		{"create", "", "new", nil, false},
		{"already identical", "same", "same", map[string]any{"sha256": shaHex("other")}, false},
		{"in place", "old", "new", nil, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m, dir := setupTestModule(t)
			p := filepath.Join(dir, "f")
			if c.disk != "" {
				mustWrite(t, p, c.disk)
			}
			if c.link {
				os.Link(p, p+".link")
			}
			m.ops.closeFile = closeFailing
			w := writeReq(m, p, c.content, c.expect)
			if w.Code != 500 || errCode(t, w) != "io_error" {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
			if strings.Contains(w.Body.String(), c.content) {
				t.Fatal("error carries file content")
			}
			if c.name == "replace" && mustRead(t, p) != "old" {
				t.Fatal("reported failure after replacing the file")
			}
			if _, err := os.Lstat(p); c.name == "create" && !os.IsNotExist(err) {
				t.Fatal("reported failure after creating the file")
			}
			noTempLeft(t, dir)
		})
	}
}
