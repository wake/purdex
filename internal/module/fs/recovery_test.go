package fs

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// plant lays out what a crash leaves: the file as the crash left it plus a backup made while it still had its old inode.
func plant(t *testing.T, m *FsModule, p, orig, next string) string {
	t.Helper()
	real, _ := filepath.EvalSymlinks(p)
	fi, err := os.Stat(real)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(m.recoveryRoot(), "b1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(dir, "orig"), orig)
	mustWrite(t, filepath.Join(dir, "new"), next)
	meta, _ := json.Marshal(backupMeta{Path: real, Dev: sysOf(fi).dev, Ino: sysOf(fi).ino})
	mustWrite(t, filepath.Join(dir, "meta.json"), string(meta))
	return dir
}

const (
	secOrig = "SECRET-original-content"
	secNew  = "SECRET-new-content-longer"
)

// The five crash points, then what must be left of the file and the backup.
func TestRecoveryCrashPoints(t *testing.T) {
	cases := []struct {
		name, disk, want string
		kept             bool
	}{
		{"after the backup, before truncating", secOrig, secOrig, false},
		{"after truncating", "", secOrig, false},
		{"half written", secNew[:9], secOrig, false},
		{"fully written, backup not yet deleted", secNew, secNew, false},
		{"restore interrupted", secOrig[:7], secOrig, false},
		{"edited by someone afterwards", "something else", "something else", true},
		{"longer than both", strings.Repeat("x", 100), strings.Repeat("x", 100), true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			logs := captureLog(t)
			m, dir := setupTestModule(t)
			p := filepath.Join(dir, "f")
			mustWrite(t, p, c.disk)
			bk := plant(t, m, p, secOrig, secNew)
			m.recoverAll(m.backupNames())
			if mustRead(t, p) != c.want || exists(bk) != c.kept {
				t.Fatalf("file %q kept=%v", mustRead(t, p), exists(bk))
			}
			if strings.Contains(logs.String(), "SECRET") {
				t.Fatalf("log carries content: %s", logs)
			}
			if c.kept && !strings.Contains(logs.String(), bk) {
				t.Fatalf("log does not name the backup: %s", logs)
			}
		})
	}
}

func TestRecoveryWithoutMetaDeletesBackup(t *testing.T) {
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "untouched")
	bk := plant(t, m, p, "a", "b")
	os.Remove(filepath.Join(bk, "meta.json"))
	m.recoverAll(m.backupNames())
	if exists(bk) || mustRead(t, p) != "untouched" {
		t.Fatal("backup without meta must be dropped and the file left alone")
	}
}

func TestRecoveryKeepsWhatItCannotUnderstand(t *testing.T) {
	cases := map[string]func(bk, p string){
		"meta unreadable":    func(bk, _ string) { os.WriteFile(filepath.Join(bk, "meta.json"), []byte("{nope"), 0o600) },
		"orig missing":       func(bk, _ string) { os.Remove(filepath.Join(bk, "orig")) },
		"new missing":        func(bk, _ string) { os.Remove(filepath.Join(bk, "new")) },
		"file missing":       func(_, p string) { os.Remove(p) },
		"not a regular file": func(_, p string) { os.Remove(p); os.Mkdir(p, 0o755) },
		"other inode": func(_, p string) {
			mustWrite(t, p+".x", "")
			os.Rename(p+".x", p)
		},
	}
	for name, spoil := range cases {
		t.Run(name, func(t *testing.T) {
			logs := captureLog(t)
			m, dir := setupTestModule(t)
			p := filepath.Join(dir, "f")
			mustWrite(t, p, "")
			bk := plant(t, m, p, secOrig, secNew)
			spoil(bk, p)
			before, _ := os.Lstat(p)
			m.recoverAll(m.backupNames())
			after, err := os.Lstat(p)
			if !exists(bk) {
				t.Fatal("backup deleted")
			}
			if (before == nil) != (err != nil) || (err == nil && (before.Size() != after.Size() || before.Mode() != after.Mode())) {
				t.Fatal("the file was touched")
			}
			if !strings.Contains(logs.String(), bk) || strings.Contains(logs.String(), "SECRET") {
				t.Fatalf("log: %s", logs)
			}
		})
	}
}

func TestRecoveryRestoreFailureKeepsBackup(t *testing.T) {
	captureLog(t)
	m, dir := setupTestModule(t)
	m.ops.overwrite = func(*os.File, io.Reader) error { return io.ErrClosedPipe }
	p := filepath.Join(dir, "f")
	mustWrite(t, p, secNew[:5])
	bk := plant(t, m, p, secOrig, secNew)
	m.recoverAll(m.backupNames())
	if !exists(bk) {
		t.Fatal("backup deleted although the restore failed")
	}
}

func TestRecoveryOneBadBackupDoesNotStopTheRest(t *testing.T) {
	captureLog(t)
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "")
	bk := plant(t, m, p, secOrig, secNew)
	bad := filepath.Join(m.recoveryRoot(), "a0")
	os.MkdirAll(bad, 0o700)
	os.WriteFile(filepath.Join(bad, "meta.json"), []byte("garbage"), 0o600)
	m.recoverAll(m.backupNames())
	if !exists(bad) || exists(bk) || mustRead(t, p) != secOrig {
		t.Fatal("the good backup was not processed")
	}
}

func TestStartRecoversInTheBackgroundAndNeverFails(t *testing.T) {
	captureLog(t)
	m, dir := setupTestModule(t)
	p := filepath.Join(dir, "f")
	mustWrite(t, p, secNew[:4])
	bk := plant(t, m, p, secOrig, secNew)
	os.MkdirAll(filepath.Join(m.recoveryRoot(), "a0"), 0o700)
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 200 && exists(bk); i++ {
		time.Sleep(25 * time.Millisecond)
	}
	if exists(bk) || mustRead(t, p) != secOrig {
		t.Fatalf("not recovered: %q", mustRead(t, p))
	}
}

// Whichever side takes the locks first, the write wins and nothing is half of each.
func TestRecoveryAndWriteOnTheSameFileDoNotOverwriteEachOther(t *testing.T) {
	captureLog(t)
	for round := 0; round < 30; round++ {
		m, dir := setupTestModule(t)
		p := filepath.Join(dir, "f")
		mustWrite(t, p, secNew[:6])
		plant(t, m, p, secOrig, secNew)
		names := m.backupNames()
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); m.recoverAll(names) }()
		go func() { defer wg.Done(); writeReq(m, p, "mine", nil) }()
		wg.Wait()
		if got := mustRead(t, p); got != "mine" {
			t.Fatalf("round %d: %q", round, got)
		}
	}
}

// A file that shrinks while it is compared must not count as equal: a match deletes the backup.
func TestSameBytesRejectsAShortFile(t *testing.T) {
	if sameBytes(strings.NewReader("ab"), strings.NewReader("ab\x00\x00"), 4) {
		t.Fatal("a short read counted as equal")
	}
	if !sameBytes(strings.NewReader("abcd"), strings.NewReader("abcdef"), 4) {
		t.Fatal("equal prefix rejected")
	}
}

// The file is rewritten after it was compared: neither restoring nor deleting the backup is right any more.
func TestRecoveryRechecksRightBeforeActing(t *testing.T) {
	for name, disk := range map[string]string{"half written": secNew[:9], "complete": secNew} {
		t.Run(name, func(t *testing.T) {
			captureLog(t)
			m, dir := setupTestModule(t)
			p := filepath.Join(dir, "f")
			mustWrite(t, p, disk)
			bk := plant(t, m, p, secOrig, secNew)
			m.ops.beforeCommit = func() error { return os.WriteFile(p, []byte("theirs"), 0o644) }
			m.recoverAll(m.backupNames())
			if got := mustRead(t, p); (got != "theirs" && got != disk) || !exists(bk) {
				t.Fatalf("file %q kept=%v", got, exists(bk))
			}
		})
	}
}
