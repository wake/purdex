package fs

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func tempRecords(t *testing.T, m *FsModule) []string {
	t.Helper()
	es, _ := os.ReadDir(filepath.Join(m.dataDir, "fs-temp"))
	var out []string
	for _, e := range es {
		out = append(out, e.Name())
	}
	return out
}

func plantTemp(t *testing.T, m *FsModule, name, recorded string) {
	t.Helper()
	os.MkdirAll(filepath.Join(m.dataDir, "fs-temp"), 0o700)
	mustWrite(t, filepath.Join(m.dataDir, "fs-temp", name), recorded)
}

func TestTempRecordExistsWhileTheTempFileDoes(t *testing.T) {
	for _, create := range []bool{false, true} {
		m, dir := setupTestModule(t)
		p := filepath.Join(dir, "f")
		if !create {
			mustWrite(t, p, "old")
		}
		seen := false
		m.ops.beforeCommit = func() error {
			seen = true
			rs := tempRecords(t, m)
			if len(rs) != 1 {
				t.Fatalf("records %v", rs)
			}
			rp := filepath.Join(m.dataDir, "fs-temp", rs[0])
			real, _ := filepath.EvalSymlinks(dir)
			want := filepath.Join(real, ".pdx-"+rs[0])
			if mustRead(t, rp) != want || !exists(want) {
				t.Fatalf("record %q, want %q (exists %v)", mustRead(t, rp), want, exists(want))
			}
			if fi, _ := os.Stat(rp); fi.Mode().Perm() != 0o600 {
				t.Fatalf("record mode %v", fi.Mode())
			}
			if fi, _ := os.Stat(filepath.Dir(rp)); fi.Mode().Perm() != 0o700 {
				t.Fatalf("dir mode %v", fi.Mode())
			}
			return nil
		}
		if w := writeReq(m, p, "new", nil); w.Code != 200 || !seen {
			t.Fatalf("create=%v %d %s", create, w.Code, w.Body)
		}
		if len(tempRecords(t, m)) != 0 {
			t.Fatalf("create=%v: record left after a save", create)
		}
	}
}

func TestNoTempRecordLeftAfterAFailedSave(t *testing.T) {
	for _, create := range []bool{false, true} {
		m, dir := setupTestModule(t)
		p := filepath.Join(dir, "f")
		if !create {
			mustWrite(t, p, "old")
		}
		m.ops.beforeCommit = func() error { return os.ErrInvalid }
		if w := writeReq(m, p, "new", nil); w.Code == 200 {
			t.Fatal("expected failure")
		}
		if len(tempRecords(t, m)) != 0 {
			t.Fatalf("create=%v: record left", create)
		}
		noTempLeft(t, dir)
	}
}

func TestTempRecordStaysWhenTheTempFileCannotBeRemoved(t *testing.T) {
	m, dir := setupTestModule(t)
	noExclusiveMove(m)
	m.ops.linkFile = func(from, to string) error {
		if err := os.Link(from, to); err != nil {
			return err
		}
		os.Remove(from)
		mustWrite(t, filepath.Join(from, "busy"), "")
		return nil
	}
	if w := writeReq(m, filepath.Join(dir, "f"), "new", nil); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(tempRecords(t, m)) != 1 {
		t.Fatal("record dropped while the temp name is still there")
	}
}

func TestSaveSucceedsWhenTheRecordCannotBeWritten(t *testing.T) {
	for _, dd := range []string{"", "file"} {
		m, dir := setupTestModule(t)
		m.dataDir = dd
		if dd != "" {
			m.dataDir = filepath.Join(t.TempDir(), dd)
			mustWrite(t, m.dataDir, "not a directory")
		}
		p := filepath.Join(dir, "f")
		mustWrite(t, p, "old")
		if w := writeReq(m, p, "new", nil); w.Code != 200 || mustRead(t, p) != "new" {
			t.Fatalf("dataDir %q: %d %s", dd, w.Code, w.Body)
		}
		if w := writeReq(m, p+"2", "x", nil); w.Code != 200 {
			t.Fatalf("create: %d %s", w.Code, w.Body)
		}
	}
}

func TestStartRemovesRecordedTempFiles(t *testing.T) {
	captureLog(t)
	m, dir := setupTestModule(t)
	tmp := filepath.Join(dir, ".pdx-aaaa")
	mustWrite(t, tmp, "half a save")
	plantTemp(t, m, "aaaa", tmp)
	mustWrite(t, filepath.Join(dir, ".pdx-unrecorded"), "not ours to judge")
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 200 && (exists(tmp) || len(tempRecords(t, m)) > 0); i++ {
		time.Sleep(25 * time.Millisecond)
	}
	if exists(tmp) || len(tempRecords(t, m)) != 0 {
		t.Fatal("temp file or record left")
	}
	if !exists(filepath.Join(dir, ".pdx-unrecorded")) {
		t.Fatal("a temp-looking file without a record was deleted")
	}
}

func TestSweepNeverDeletesWhatTheRecordDoesNotExactlyNameAsATempFile(t *testing.T) {
	cases := map[string]func(dir string) (recorded, victim string){
		"another file name": func(dir string) (string, string) {
			p := filepath.Join(dir, "precious")
			mustWrite(t, p, "x")
			return p, p
		},
		"a relative path": func(dir string) (string, string) {
			mustWrite(t, filepath.Join(dir, ".pdx-r"), "x")
			return ".pdx-r", filepath.Join(dir, ".pdx-r")
		},
		"a folder": func(dir string) (string, string) {
			p := filepath.Join(dir, ".pdx-r")
			os.Mkdir(p, 0o755)
			return p, p
		},
		"a link": func(dir string) (string, string) {
			mustWrite(t, filepath.Join(dir, "target"), "x")
			p := filepath.Join(dir, ".pdx-r")
			os.Symlink("target", p)
			return p, filepath.Join(dir, "target")
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			logs := captureLog(t)
			m, dir := setupTestModule(t)
			recorded, victim := setup(dir)
			plantTemp(t, m, "r", recorded)
			m.sweepTemps(m.tempNames())
			if !exists(victim) {
				t.Fatal("deleted")
			}
			if !strings.Contains(logs.String(), recorded) {
				t.Fatalf("log does not name the path: %s", logs)
			}
		})
	}
}

func TestSweepKeepsTheRecordWhileTheDirectoryIsMissing(t *testing.T) {
	captureLog(t)
	m, dir := setupTestModule(t)
	plantTemp(t, m, "gone", filepath.Join(dir, "unmounted", ".pdx-gone"))
	plantTemp(t, m, "done", filepath.Join(dir, ".pdx-done")) // directory exists, temp file already gone
	m.sweepTemps(m.tempNames())
	if rs := tempRecords(t, m); len(rs) != 1 || rs[0] != "gone" {
		t.Fatalf("records %v", rs)
	}
}
