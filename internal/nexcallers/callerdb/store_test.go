package callerdb

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
)

// clock is a settable now.
type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func openAt(t *testing.T, path string, now func() time.Time) *Store {
	t.Helper()
	s, err := Open(path, now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func open(t *testing.T) *Store {
	t.Helper()
	return openAt(t, filepath.Join(t.TempDir(), "nex_callers.db"), time.Now)
}

func spec(name, dir string) Spec {
	return Spec{Name: name, Dir: dir, Models: []string{"haiku"}, Efforts: []string{"low"}, WritablePaths: []string{},
		MaxRunning: 2, MaxTurnsPerHour: 30, MaxTurnSeconds: 300}
}

func create(t *testing.T, s *Store, name, dir string) (Caller, string) {
	t.Helper()
	c, tok, err := s.Create(spec(name, dir))
	if err != nil {
		t.Fatalf("create %s at %s: %v", name, dir, err)
	}
	return c, tok
}

func TestStore_OwnerOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nex_callers.db")
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil { // whatever the umask
		t.Fatal(err)
	}
	s := openAt(t, path, time.Now)
	create(t, s, "chat", "/r/chat")
	for _, suffix := range []string{"", "-wal", "-shm"} {
		fi, err := os.Stat(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Errorf("%q is %v, want 0600", suffix, fi.Mode().Perm())
		}
	}
}

func TestStore_KeepsNoToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nex_callers.db")
	s := openAt(t, path, time.Now)
	c, tok := create(t, s, "chat", "/r/chat")
	seen := false
	for _, suffix := range []string{"", "-wal"} {
		b, err := os.ReadFile(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		seen = seen || bytes.Contains(b, []byte(c.ID))
		if bytes.Contains(b, []byte(tok)) || bytes.Contains(b, []byte(strings.TrimPrefix(tok, nexcallers.TokenPrefix))) {
			t.Errorf("the token is in the file %q", suffix)
		}
	}
	if !seen {
		t.Error("the row is in neither file: this test looked at nothing")
	}
}

func TestCreate_RoundTrip(t *testing.T) {
	ck := &clock{time.UnixMilli(1_000_000)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	sp := spec("chat", "/r/chat")
	sp.Models, sp.WritablePaths = []string{"haiku", "sonnet"}, []string{"notes/today.md"}
	c, tok, err := s.Create(sp)
	if err != nil {
		t.Fatal(err)
	}
	if !nexcallers.IsToken(tok) || !nexcallers.ValidID(c.ID) {
		t.Errorf("token of %d bytes, id %q", len(tok), c.ID)
	}
	want := Caller{ID: c.ID, Spec: sp, CreatedAt: 1_000_000}
	got, err := s.Get(c.ID)
	if err != nil || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(c, want) {
		t.Errorf("get = %+v %v\ncreate = %+v\nwant %+v", got, err, c, want)
	}
	ck.t = ck.t.Add(time.Second)
	d, _ := create(t, s, "other", "/r/other")
	if _, err := s.Revoke(c.ID); err != nil {
		t.Fatal(err)
	}
	list, err := s.List()
	if err != nil || len(list) != 2 || list[0].ID != c.ID || list[1].ID != d.ID || list[0].RevokedAt == 0 || list[1].RevokedAt != 0 {
		t.Errorf("list = %+v %v, want both, oldest first, the first revoked", list, err)
	}
	if _, err := s.Get("nc_000000000000"); !errors.Is(err, ErrNotFound) {
		t.Errorf("get of an unknown id: %v", err)
	}
}

func TestCreate_Name(t *testing.T) {
	s := open(t)
	for _, n := range []string{"", "Chat", "chat_1", "-chat", strings.Repeat("a", 33), "chat\n", "聊天"} {
		if _, _, err := s.Create(spec(n, "/r/x")); !errors.Is(err, ErrBadName) {
			t.Errorf("%q: %v, want ErrBadName", n, err)
		}
	}
	create(t, s, strings.Repeat("a", 32), "/r/x")
}

// The overlap check compares names, so a name that is not the plain absolute one is refused here too, not only by the API.
func TestCreate_BadDir(t *testing.T) {
	s := open(t)
	for _, d := range []string{"", ".", "r/chat", "./r", "/r/chat/", "/r/../r/chat", "/r//chat", "/r/./chat", "~/chat"} {
		if _, _, err := s.Create(spec("chat", d)); !errors.Is(err, ErrBadDir) {
			t.Errorf("%q: %v, want ErrBadDir", d, err)
		}
	}
	create(t, s, "chat", "/r/chat")
}

func TestCreate_DirOverlap(t *testing.T) {
	s := open(t)
	c, _ := create(t, s, "chat", "/r/chat")
	for _, d := range []string{"/r/chat", "/r/chat/a", "/r"} {
		if _, _, err := s.Create(spec("b", d)); !errors.Is(err, ErrDirOverlaps) {
			t.Errorf("%s: %v, want ErrDirOverlaps", d, err)
		}
	}
	create(t, s, "sibling", "/r/chat-2")
	if ok, err := s.Revoke(c.ID); !ok || err != nil {
		t.Fatalf("revoke = %v %v", ok, err)
	}
	create(t, s, "again", "/r/chat")
}

// One directory can have several names that no string comparison relates: another case on a case-insensitive volume, a firmlink. A
// symlink stands in for them here, so the test does not depend on the volume.
func TestCreate_DirAliasOverlap(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "real", "chat", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "real", "other"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "real"), filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	s := open(t)
	create(t, s, "chat", filepath.Join(root, "real", "chat"))
	for _, d := range []string{"alias/chat", "alias/chat/sub", "alias"} {
		if _, _, err := s.Create(spec("b", filepath.Join(root, d))); !errors.Is(err, ErrDirOverlaps) {
			t.Errorf("%s: %v, want ErrDirOverlaps", d, err)
		}
	}
	create(t, s, "other", filepath.Join(root, "alias", "other"))
}

func TestCreate_DirOtherCase(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "chat"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "CHAT")); err != nil {
		t.Skip("this volume tells the cases apart")
	}
	s := open(t)
	create(t, s, "chat", filepath.Join(root, "chat"))
	if _, _, err := s.Create(spec("b", filepath.Join(root, "CHAT"))); !errors.Is(err, ErrDirOverlaps) {
		t.Errorf("the same directory in another case: %v, want ErrDirOverlaps", err)
	}
}

func TestCreate_ConcurrentOverlap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	for i, dirs := range [][2]string{{"/a/x", "/a/x/y"}, {"/b/x", "/b/x/y"}, {"/c/x", "/c/x/y"}} {
		// two handles on one file: the transaction has to do it, not a mutex or a single connection of one Store
		stores := [2]*Store{openAt(t, path, time.Now), openAt(t, path, time.Now)}
		var errs [2]error
		start := make(chan struct{})
		var wg sync.WaitGroup
		for k := range dirs {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, _, errs[k] = stores[k].Create(spec(string(rune('a'+i))+string(rune('0'+k)), dirs[k]))
			}()
		}
		close(start)
		wg.Wait()
		if (errs[0] == nil) == (errs[1] == nil) || !errors.Is(errors.Join(errs[0], errs[1]), ErrDirOverlaps) {
			t.Errorf("round %d: %v and %v, want exactly one ErrDirOverlaps", i, errs[0], errs[1])
		}
	}
}

// The race above may never happen in a run. What rules it out is that a transaction holds the write lock from its start, before
// Create reads the live rows.
func TestCreate_TransactionLocksFirst(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	tx, err := openAt(t, path, time.Now).db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	other, err := sql.Open("sqlite", path) // no busy_timeout: it is told at once
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	other.SetMaxOpenConns(1)
	if _, err := other.Exec(`BEGIN IMMEDIATE`); err == nil {
		t.Error("another writer got in while a transaction was open")
	}
	tx.Rollback()
	if _, err := other.Exec(`BEGIN IMMEDIATE`); err != nil {
		t.Errorf("after the transaction ended: %v", err)
	}
}

// atFirstStat runs fn once, when a Create first looks at a directory.
func atFirstStat(t *testing.T, fn func()) {
	t.Cleanup(func() { stat = os.Stat })
	stat = func(p string) (os.FileInfo, error) {
		stat = os.Stat
		fn()
		return os.Stat(p)
	}
}

func TestCreate_LooksAtDirsWithoutTheLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, time.Now)
	c, _ := create(t, s, "a", "/r/a")
	other, err := sql.Open("sqlite", path) // no busy_timeout: it is told at once
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	ran := false
	atFirstStat(t, func() {
		ran = true
		if _, err := other.Exec(`UPDATE callers SET revoked_at = 1 WHERE id = ?`, c.ID); err != nil {
			t.Errorf("a revocation while a directory is looked at: %v", err)
		}
	})
	create(t, s, "b", "/r/b")
	if !ran {
		t.Error("no directory was looked at")
	}
}

// Only the look at the directories can tell that these two are one, so it has to be made again.
func TestCreate_LooksAgainWhenTheCallersChanged(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "real", "chat"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "real"), filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	s := open(t)
	create(t, s, "a", "/r/a")
	atFirstStat(t, func() { create(t, s, "first", filepath.Join(root, "real", "chat")) })
	if _, _, err := s.Create(spec("second", filepath.Join(root, "alias", "chat"))); !errors.Is(err, ErrDirOverlaps) {
		t.Errorf("a caller made meanwhile on the same directory: %v, want ErrDirOverlaps", err)
	}
}

func TestCreate_NameInUse(t *testing.T) {
	s := open(t)
	c, _ := create(t, s, "chat", "/r/a")
	if _, _, err := s.Create(spec("chat", "/r/b")); !errors.Is(err, ErrNameInUse) {
		t.Fatalf("a live name again: %v", err)
	}
	if _, err := s.Revoke(c.ID); err != nil {
		t.Fatal(err)
	}
	if d, _ := create(t, s, "chat", "/r/b"); d.ID == c.ID {
		t.Error("the new caller has the revoked one's id")
	}
}

func TestRevoke(t *testing.T) {
	s := open(t)
	c, _ := create(t, s, "chat", "/r/a")
	for i, want := range []bool{true, false} {
		if ok, err := s.Revoke(c.ID); ok != want || err != nil {
			t.Errorf("revoke %d = %v %v, want %v", i, ok, err, want)
		}
	}
	if _, err := s.Revoke("nc_000000000000"); !errors.Is(err, ErrNotFound) {
		t.Errorf("an unknown id: %v", err)
	}
}

func TestAuthenticate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, time.Now)
	a, tokA := create(t, s, "a", "/r/a")
	b, tokB := create(t, s, "b", "/r/b")
	check := func(s *Store, tok, want string) {
		t.Helper()
		if c, ok := s.Authenticate(tok); ok != (want != "") || c.ID != want {
			t.Errorf("authenticate = %q %v, want %q", c.ID, ok, want)
		}
	}
	check(s, tokA, a.ID)
	check(s, tokB, b.ID)
	check(s, nexcallers.TokenPrefix+strings.Repeat("0", 64), "")
	check(s, "", "")
	if _, err := s.Revoke(a.ID); err != nil {
		t.Fatal(err)
	}
	check(s, tokA, "")
	check(s, tokB, b.ID)
	s.Close()
	check(s, tokB, "") // a database that cannot be read lets nobody in
	s = openAt(t, path, time.Now)
	check(s, tokA, "")
	check(s, tokB, b.ID)
}

func TestAuthenticate_LastUsed(t *testing.T) {
	ck := &clock{time.UnixMilli(1_000_000)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	c, tok := create(t, s, "a", "/r/a")
	used := func(want int64) {
		t.Helper()
		if _, ok := s.Authenticate(tok); !ok {
			t.Fatal("refused")
		}
		if got, err := s.Get(c.ID); err != nil || got.LastUsedAt != want {
			t.Errorf("last used = %d %v, want %d", got.LastUsedAt, err, want)
		}
	}
	used(1_000_000)
	ck.t = ck.t.Add(59 * time.Second)
	used(1_000_000)
	ck.t = ck.t.Add(time.Second)
	used(1_060_000)
}

// The note of the use can wait for the write lock. A caller revoked meanwhile is refused and its row is left alone.
func TestAuthenticate_RevokedWhileNoting(t *testing.T) {
	ck := &clock{time.UnixMilli(1_000_000)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	c, tok := create(t, s, "a", "/r/a")
	s.beforeNote = func() {
		if _, err := s.Revoke(c.ID); err != nil {
			t.Error(err)
		}
	}
	if _, ok := s.Authenticate(tok); ok {
		t.Error("accepted after the revocation was committed")
	}
	if got, err := s.Get(c.ID); err != nil || got.LastUsedAt != 0 {
		t.Errorf("last used = %d %v, want 0: the row was revoked", got.LastUsedAt, err)
	}
}

// Requests that all read the same old last_used_at write it once.
func TestAuthenticate_NotesOnce(t *testing.T) {
	ck := &clock{time.UnixMilli(1_001_000)}
	s := openAt(t, filepath.Join(t.TempDir(), "c.db"), ck.now)
	c, tok := create(t, s, "a", "/r/a")
	s.beforeNote = func() {
		s.beforeNote = nil
		ck.t = time.UnixMilli(1_000_000)
		if _, ok := s.Authenticate(tok); !ok { // another request, one second older, gets there first
			t.Error("refused")
		}
	}
	if _, ok := s.Authenticate(tok); !ok {
		t.Error("refused")
	}
	if got, err := s.Get(c.ID); err != nil || got.LastUsedAt != 1_000_000 {
		t.Errorf("last used = %d %v, want the first note only", got.LastUsedAt, err)
	}
}

// SQLite must not get to use a sidecar that others can read.
func TestOpen_TightensOldSidecarsFirst(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := os.WriteFile(path+suffix, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path+suffix, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := restrict(path); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if fi, err := os.Stat(path + suffix); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%q: %v %v, want 0600", suffix, fi, err)
		}
	}
}

func TestOpen_RefusesSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.db")
	openAt(t, target, time.Now).Close()
	link := filepath.Join(dir, "c.db")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if s, err := Open(link, time.Now); err == nil {
		s.Close()
		t.Error("opened through a symlink")
	}
}

func TestOpen_KeepsRows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.db")
	s := openAt(t, path, time.Now)
	c, _ := create(t, s, "a", "/r/a")
	s.Close()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	var v int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&v); err != nil || v != schemaVersion {
		t.Errorf("user_version = %d %v, want %d", v, err, schemaVersion)
	}
	db.Close()
	if got, err := openAt(t, path, time.Now).Get(c.ID); err != nil || got.Name != "a" {
		t.Errorf("after a reopen: %+v %v", got, err)
	}
}
