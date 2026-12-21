package fs

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func backupDirs(t *testing.T, m *FsModule) []string {
	t.Helper()
	es, err := os.ReadDir(filepath.Join(m.dataDir, "fs-recovery"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range es {
		out = append(out, filepath.Join(m.dataDir, "fs-recovery", e.Name()))
	}
	return out
}

// linked makes p a hard-linked file, which is always overwritten in place.
func linked(t *testing.T, p, content string) {
	t.Helper()
	mustWrite(t, p, content)
	if err := os.Link(p, p+".link"); err != nil {
		t.Fatal(err)
	}
}

func TestInPlaceBackupLayoutExistsBeforeTruncate(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	real, _ := filepath.EvalSymlinks(p)
	checked := false
	m.ops.overwrite = func(f *os.File, r io.Reader) error {
		checked = true
		bs := backupDirs(t, m)
		if len(bs) != 1 {
			t.Fatalf("backups %v", bs)
		}
		if fi, _ := os.Stat(bs[0]); fi.Mode().Perm() != 0o700 {
			t.Fatalf("dir mode %v", fi.Mode())
		}
		for name, want := range map[string]string{"orig": "old", "new": "new"} {
			fp := filepath.Join(bs[0], name)
			if fi, _ := os.Stat(fp); fi.Mode().Perm() != 0o600 || mustRead(t, fp) != want {
				t.Fatalf("%s: mode %v content %q", name, fi.Mode(), mustRead(t, fp))
			}
		}
		fp := filepath.Join(bs[0], "meta.json")
		if fi, _ := os.Stat(fp); fi.Mode().Perm() != 0o600 {
			t.Fatalf("meta mode %v", fi.Mode())
		}
		var meta backupMeta
		if err := json.Unmarshal([]byte(mustRead(t, fp)), &meta); err != nil {
			t.Fatal(err)
		}
		fi, _ := os.Stat(p)
		if meta.Path != real || meta.Ino != sysOf(fi).ino || meta.Dev != sysOf(fi).dev {
			t.Fatalf("meta %+v", meta)
		}
		return overwriteFile(f, r)
	}
	if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if !checked || len(backupDirs(t, m)) != 0 {
		t.Fatalf("checked=%v backups=%v", checked, backupDirs(t, m))
	}
}

func TestInPlaceBackupFailureLeavesOriginalAlone(t *testing.T) {
	m, dir := setupTestModule(t)
	m.dataDir = filepath.Join(t.TempDir(), "notadir")
	mustWrite(t, m.dataDir, "i am a file")
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	m.ops.overwrite = func(*os.File, io.Reader) error { t.Fatal("file was touched"); return nil }
	if w := writeReq(m, p, "new", nil); w.Code == 200 || mustRead(t, p) != "old" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
}

func TestInPlaceHalfBuiltBackupIsRemoved(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.syncDir = func(string) error { return errors.New("sync failed") }
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	if w := writeReq(m, p, "new", nil); w.Code != 500 || mustRead(t, p) != "old" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
	if len(backupDirs(t, m)) != 0 {
		t.Fatal("half-built backup left")
	}
}

func TestInPlaceWithoutDataDirRefusesAndKeepsFile(t *testing.T) {
	m, dir := setupTestModule(t)
	m.dataDir = ""
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	if w := writeReq(m, p, "new", nil); w.Code != 500 || mustRead(t, p) != "old" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
}

func TestInPlaceFailureRestoresOriginal(t *testing.T) {
	cases := map[string]func(f *os.File, r io.Reader) error{
		"write fails after truncating": func(f *os.File, r io.Reader) error {
			f.Truncate(0)
			f.WriteAt([]byte("SECRET-n"), 0)
			return errors.New("write: disk fell over")
		},
		"flush fails after a full write": func(f *os.File, r io.Reader) error {
			overwriteFile(f, r)
			return errors.New("fsync: disk fell over")
		},
	}
	for name, failing := range cases {
		t.Run(name, func(t *testing.T) {
			m, dir := setupTestModule(t)
			p := filepath.Join(dir, "f")
			linked(t, p, "SECRET-old")
			calls := 0
			m.ops.overwrite = func(f *os.File, r io.Reader) error {
				if calls++; calls == 1 {
					return failing(f, r)
				}
				return overwriteFile(f, r)
			}
			w := writeReq(m, p, "SECRET-new", nil)
			if w.Code != 500 || mustRead(t, p) != "SECRET-old" || mustRead(t, p+".link") != "SECRET-old" {
				t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
			}
			if strings.Contains(w.Body.String(), "SECRET") || len(backupDirs(t, m)) != 0 {
				t.Fatalf("body %s backups %v", w.Body, backupDirs(t, m))
			}
		})
	}
}

func TestInPlaceRestoreFailureKeepsBackupAndNamesIt(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "SECRET-old")
	m.ops.overwrite = func(f *os.File, r io.Reader) error {
		f.Truncate(0)
		return errors.New("disk is gone")
	}
	w := writeReq(m, p, "SECRET-new", nil)
	bs := backupDirs(t, m)
	if w.Code != 500 || len(bs) != 1 {
		t.Fatalf("%d %s %v", w.Code, w.Body, bs)
	}
	if !strings.Contains(w.Body.String(), bs[0]) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("message %s", w.Body)
	}
	if mustRead(t, filepath.Join(bs[0], "orig")) != "SECRET-old" {
		t.Fatal("backup does not hold the original")
	}
}

func TestInPlaceCloseFailureKeepsBackupAndNamesIt(t *testing.T) {
	m, dir := setupTestModule(t)
	m.ops.closeFile = closeFailing
	p := filepath.Join(dir, "f")
	linked(t, p, "SECRET-old")
	w := writeReq(m, p, "SECRET-new", nil)
	bs := backupDirs(t, m)
	if w.Code != 500 || len(bs) != 1 || !strings.Contains(w.Body.String(), bs[0]) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("%d %s %v", w.Code, w.Body, bs)
	}
}

func TestInPlaceAbortDropsBackup(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("edited by someone"), 0o644) }
	if w := writeReq(m, p, "mine", nil); w.Code != 409 || mustRead(t, p) != "edited by someone" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(backupDirs(t, m)) != 0 {
		t.Fatal("backup left after an abort")
	}
}

// The backup needs the original, which a write-only file cannot give; saving still works, without one.
func TestInPlaceUnreadableHardLinkedFileIsStillSaved(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores permissions")
	}
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "old")
	os.Chmod(p, 0o200)
	if w := writeReq(m, p, "new", nil); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	os.Chmod(p, 0o600)
	if mustRead(t, p) != "new" || mustRead(t, p+".link") != "new" || len(backupDirs(t, m)) != 0 {
		t.Fatal("not saved or backup left")
	}
}

// Someone else finishes a write to the same file between our failure and the restore: their content must survive.
func TestInPlaceFailureNeverRestoresOverAnotherWriter(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "SECRET-old")
	calls := 0
	m.ops.overwrite = func(f *os.File, r io.Reader) error {
		if calls++; calls > 1 {
			return overwriteFile(f, r)
		}
		f.Truncate(0)
		f.WriteAt([]byte("theirs, complete"), 0)
		return errors.New("write: disk fell over")
	}
	w := writeReq(m, p, "SECRET-new", nil)
	bs := backupDirs(t, m)
	if w.Code != 500 || mustRead(t, p) != "theirs, complete" {
		t.Fatalf("%d %s %q", w.Code, w.Body, mustRead(t, p))
	}
	if len(bs) != 1 || !strings.Contains(w.Body.String(), bs[0]) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("backups %v message %s", bs, w.Body)
	}
}

func TestInPlaceLogsABackupItCannotDelete(t *testing.T) {
	logs := captureLog(t)
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	linked(t, p, "SECRET-old")
	m.ops.overwrite = func(f *os.File, r io.Reader) error {
		os.Chmod(backupDirs(t, m)[0], 0o500)
		return overwriteFile(f, r)
	}
	w := writeReq(m, p, "SECRET-new", nil)
	bs := backupDirs(t, m)
	if w.Code != 200 || len(bs) != 1 {
		t.Fatalf("%d %s %v", w.Code, w.Body, bs)
	}
	os.Chmod(bs[0], 0o700)
	if !strings.Contains(logs.String(), bs[0]) || strings.Contains(logs.String(), "SECRET") {
		t.Fatalf("log %q", logs)
	}
}
