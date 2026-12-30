package convfeed

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	rollName = "rollout-2026-01-02T03-04-05-" + sidR + ".jsonl"
	otherID  = "99999999-9999-4999-8999-999999999999"
	day      = "sessions/2026/01/02/"
	oldDay   = "sessions/2025/12/31/"
	archived = "archived_sessions/"
)

type rollEnv struct {
	t           *testing.T
	home, codex string
}

func newRollEnv(t *testing.T) *rollEnv {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return &rollEnv{t: t, home: home, codex: filepath.Join(home, ".codex")}
}

// meta is a first row with the given payload.id and history_mode ("" leaves the mode out), then a marker line.
func meta(id, mode, marker string) string {
	if mode != "" {
		mode = `,"history_mode":"` + mode + `"`
	}
	return `{"type":"session_meta","payload":{"session_id":"parent","id":"` + id + `"` + mode + "}}\n" + marker
}

func good(marker string) string { return meta(sidR, "paginated", marker) }

// put writes rel (under .codex) with a modification time of age before now.
func (e *rollEnv) put(rel, content string, age time.Duration) string {
	e.t.Helper()
	p := filepath.Join(e.codex, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		e.t.Fatal(err)
	}
	at := time.Now().Add(-age)
	if err := os.Chtimes(p, at, at); err != nil {
		e.t.Fatal(err)
	}
	return p
}

func (e *rollEnv) link(target, rel string) {
	e.t.Helper()
	p := filepath.Join(e.codex, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.Symlink(target, p); err != nil {
		e.t.Fatal(err)
	}
}

func hook(path string) fakeOwners {
	return fakeOwners{owners: []Owner{{TranscriptPath: path, Status: "running", FrameID: "f1"}}}
}

// wantRoll resolves and checks which file was read (its marker), or the error.
func wantRoll(t *testing.T, name string, r *RolloutResolver, marker string, wantErr error) {
	t.Helper()
	s, err := r.Resolve(context.Background(), sidR)
	got := ""
	if err == nil {
		all := readAll(t, s)
		got = all[strings.LastIndexByte(all, '\n')+1:]
		s.Closer.Close()
	}
	if got != marker || !errors.Is(err, wantErr) {
		t.Errorf("%s: read %q err %v, want %q err %v", name, got, err, marker, wantErr)
	}
}

func TestRollout_NewestModTimeWinsAcrossRoots(t *testing.T) {
	for name, newest := range map[string]string{"older date dir": oldDay, "archived": archived} {
		e := newRollEnv(t)
		for i, dir := range []string{day, oldDay, archived} {
			age := time.Duration(i+1) * time.Hour
			if dir == newest {
				age = time.Minute
			}
			e.put(dir+rollName, good(dir), age)
		}
		wantRoll(t, name, &RolloutResolver{Home: e.home}, newest, nil)
	}
}

func TestRollout_HookPath(t *testing.T) {
	e := newRollEnv(t)
	e.put(day+rollName, good("scan"), 0)
	wantRoll(t, "the hook's file, though older", &RolloutResolver{Home: e.home, Owners: hook(e.put(oldDay+rollName, good("hook"), time.Hour))}, "hook", nil)

	alias := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(e.home, alias); err != nil {
		t.Fatal(err)
	}
	wantRoll(t, "under the unresolved home", &RolloutResolver{Home: alias, Owners: hook(filepath.Join(alias, ".codex", oldDay+rollName))}, "hook", nil)

	// an extra account's directory links its sessions to the default one (internal/accounts)
	account := filepath.Join(t.TempDir(), "sessions")
	if err := os.Symlink(filepath.Join(e.codex, "sessions"), account); err != nil {
		t.Fatal(err)
	}
	wantRoll(t, "under an account's directory", &RolloutResolver{Home: e.home, Owners: hook(filepath.Join(account, "2025/12/31", rollName))}, "hook", nil)

	// the scan reads none of these, so reading "bad" means the hook's path was accepted
	outside := e.put("elsewhere/"+rollName, good("bad"), 0)
	e.link(outside, "sessions/2024/01/02/"+rollName)
	for name, p := range map[string]string{
		"outside the roots": outside,
		"same date outside": e.put("elsewhere/2025/12/31/"+rollName, good("bad"), 0), // the root has a file at that place too
		"dot dot":           e.codex + "/sessions/../elsewhere/" + rollName,
		"sibling prefix":    e.put("sessions-evil/"+rollName, good("bad"), 0),
		"symlink in root":   filepath.Join(e.codex, "sessions/2024/01/02", rollName),
		"another session":   e.put("sessions/2024/01/03/rollout-t-"+otherID+".jsonl", good("bad"), 0),
	} {
		wantRoll(t, name, &RolloutResolver{Home: e.home, Owners: hook(p)}, "scan", nil)
	}
}

func TestRollout_TheFirstRowDecidesTheCandidate(t *testing.T) {
	e := newRollEnv(t)
	wrong := e.put(day+rollName, meta(otherID, "paginated", "wrong"), 0)
	e.put(oldDay+rollName, good("next"), time.Hour) // its session_id differs from its id, as a subagent's does
	wantRoll(t, "scan", &RolloutResolver{Home: e.home}, "next", nil)
	wantRoll(t, "hook path", &RolloutResolver{Home: e.home, Owners: hook(wrong)}, "next", nil)
}

func TestRollout_Format(t *testing.T) {
	legacy := meta(sidR, "legacy", "old")
	type files map[string]string // newest first by the name of the directory: day, then oldDay
	for name, c := range map[string]struct {
		files  files
		marker string
		err    error
	}{
		"legacy":                       {files{day + rollName: legacy}, "", ErrUnsupportedFormat},
		"no history_mode":              {files{day + rollName: meta(sidR, "", "x")}, "", ErrUnsupportedFormat},
		"only .zst":                    {files{day + rollName + ".zst": "z"}, "", ErrUnsupportedFormat},
		"wrong id beside a .zst":       {files{day + rollName: meta(otherID, "paginated", "x"), oldDay + rollName + ".zst": "z"}, "", ErrUnsupportedFormat},
		".jsonl beside a newer .zst":   {files{day + rollName + ".zst": "z", oldDay + rollName: good("plain")}, "plain", nil},
		"newer legacy, older readable": {files{day + rollName: legacy, oldDay + rollName: good("x")}, "", ErrUnsupportedFormat},
	} {
		e := newRollEnv(t)
		for rel, content := range c.files {
			age := time.Hour
			if strings.HasPrefix(rel, day) {
				age = 0
			}
			e.put(rel, content, age)
		}
		wantRoll(t, name, &RolloutResolver{Home: e.home}, c.marker, c.err)
	}
	e := newRollEnv(t)
	e.link(e.put("elsewhere/z", "z", 0), day+rollName+".zst")
	wantRoll(t, "a symlink posing as .zst", &RolloutResolver{Home: e.home}, "", ErrNotFound)
}

func TestRollout_AnUnusableFirstRowIsNotFound(t *testing.T) {
	for name, content := range map[string]string{
		"not finished":     strings.TrimSuffix(good(""), "\n"),
		"over 1 MiB":       strings.Replace(good("x"), `"parent"`, `"`+strings.Repeat("p", 1<<20)+`"`, 1),
		"not session_meta": strings.Replace(good("x"), "session_meta", "turn_context", 1),
		"empty":            "",
	} {
		e := newRollEnv(t)
		e.put(day+rollName, content, 0)
		wantRoll(t, name, &RolloutResolver{Home: e.home}, "", ErrNotFound)
	}
	wantRoll(t, "no roots", &RolloutResolver{Home: newRollEnv(t).home}, "", ErrNotFound)
}

func TestRollout_SymlinksAndFIFOAreNotFollowed(t *testing.T) {
	e := newRollEnv(t)
	outside := filepath.Dir(e.put("elsewhere/01/02/"+rollName, good("SECRET"), 0))
	e.link(filepath.Dir(filepath.Dir(outside)), "sessions/2026")
	e.link(filepath.Join(outside, rollName), oldDay+rollName)
	fifo := filepath.Join(e.codex, archived+rollName)
	if err := os.MkdirAll(filepath.Dir(fifo), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for _, p := range []string{filepath.Join(e.codex, day+rollName), filepath.Join(e.codex, oldDay+rollName), fifo} {
			wantRoll(t, "hook "+p, &RolloutResolver{Home: e.home, Owners: hook(p)}, "", ErrNotFound)
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("the resolver blocked on a FIFO")
	}

	// a directory swapped for a symlink after the check: by the hook's path and by the scan
	for _, byHook := range []bool{true, false} {
		e := newRollEnv(t)
		p := e.put(day+rollName, good("inside"), 0)
		other := filepath.Dir(e.put("elsewhere/"+rollName, good("SECRET"), 0))
		r := &RolloutResolver{Home: e.home, afterCheck: func() {
			os.RemoveAll(filepath.Dir(p))
			os.Symlink(other, filepath.Dir(p))
		}}
		if byHook {
			r.Owners = hook(p)
		}
		wantRoll(t, "swapped", r, "", ErrNotFound)
	}
}

func TestRollout_BoundsCancelAndBadInput(t *testing.T) {
	e := newRollEnv(t)
	e.put(archived+rollName, good("archived"), time.Hour)
	e.put(day+rollName, good("day"), 0)
	// archived_sessions is walked first: a bound that stops after it answers with what was collected
	wantRoll(t, "directories", &RolloutResolver{Home: e.home, MaxLookupDirs: 1}, "archived", nil)
	wantRoll(t, "entries", &RolloutResolver{Home: e.home, maxEntries: 1}, "archived", nil)
	wantRoll(t, "time", &RolloutResolver{Home: e.home, LookupTime: time.Nanosecond}, "", ErrNotFound)
	wantRoll(t, "within the bounds", &RolloutResolver{Home: e.home, MaxLookupDirs: 5, maxEntries: 5}, "day", nil)
	wantRoll(t, "owner lookup failed", &RolloutResolver{Home: e.home, Owners: fakeOwners{err: errors.New("boom")}}, "day", nil)

	ctx, cancel := context.WithCancel(context.Background())
	n := 0
	r := &RolloutResolver{Home: e.home, onDir: func() {
		if n++; n == 3 {
			cancel()
		}
	}}
	if _, err := r.Resolve(ctx, sidR); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled mid-scan: err = %v", err)
	}
	if _, err := (&RolloutResolver{Home: t.TempDir()}).Resolve(ctx, sidR); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled, no roots: err = %v", err)
	}
	for _, id := range []string{"", "..", ".", "a/b", `a\b`} {
		if _, err := (&RolloutResolver{Home: e.home}).Resolve(context.Background(), id); !errors.Is(err, ErrNotFound) {
			t.Errorf("id %q: err = %v", id, err)
		}
	}
}

func TestRollout_SourceFields(t *testing.T) {
	e := newRollEnv(t)
	p := e.put(day+rollName, good("x"), 0)
	for name, c := range map[string]struct {
		owners          OwnerLookup
		status, backend string
		frame           string
	}{
		"a live pane whose path is stale": {hook("/nowhere/" + rollName), "running", "terminal", "f1"},
		"no owner":                        {fakeOwners{}, "ended", "", ""},
		"lookup failed":                   {fakeOwners{err: errors.New("boom")}, "unknown", "", ""},
	} {
		s, err := (&RolloutResolver{Home: e.home, Owners: c.owners}).Resolve(context.Background(), sidR)
		if err != nil {
			t.Fatal(err)
		}
		s.Closer.Close()
		if s.Status != c.status || s.Backend != c.backend || s.FrameID != c.frame || s.Live != (c.frame != "") ||
			s.Path != p || s.Identity == "" || s.StatusAt.IsZero() || s.Earlier != nil || s.Lifetime != nil {
			t.Errorf("%s: %+v", name, s)
		}
	}
}

type ownersFunc func() []Owner

func (f ownersFunc) LiveSessions(context.Context, string) ([]Owner, error) { return f(), nil }

// The reading is dated before the lookup: a newer one that arrives while the lookup runs must win over it.
func TestRollout_StatusIsDatedBeforeTheLookup(t *testing.T) {
	e := newRollEnv(t)
	e.put(day+rollName, good("x"), 0)
	var asked time.Time
	s, err := (&RolloutResolver{Home: e.home, Owners: ownersFunc(func() []Owner {
		asked = time.Now()
		return nil
	})}).Resolve(context.Background(), sidR)
	if err != nil {
		t.Fatal(err)
	}
	s.Closer.Close()
	if s.StatusAt.After(asked) {
		t.Errorf("StatusAt is %v after the lookup began", s.StatusAt.Sub(asked))
	}
}

func TestRollout_NoFileIsLeftOpen(t *testing.T) {
	e := newRollEnv(t)
	p := e.put(day+rollName, meta(otherID, "paginated", "wrong"), 0)
	before := openFiles(t)
	left := func(when string, want int) {
		t.Helper()
		if got := openFiles(t) - before; got != want {
			t.Errorf("%s: %d files open, want %d", when, got, want)
		}
	}
	wantRoll(t, "rejected", &RolloutResolver{Home: e.home, Owners: hook(p)}, "", ErrNotFound)
	left("rejected", 0)

	e.put(oldDay+rollName, meta(sidR, "legacy", "x"), time.Hour)
	wantRoll(t, "unsupported", &RolloutResolver{Home: e.home}, "", ErrUnsupportedFormat)
	left("unsupported", 0)

	e.put(oldDay+rollName, good("x"), time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := (&RolloutResolver{Home: e.home, afterCheck: cancel}).Resolve(ctx, sidR); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled at a candidate: err = %v", err)
	}
	left("cancelled", 0)

	s, err := (&RolloutResolver{Home: e.home}).Resolve(context.Background(), sidR)
	if err != nil {
		t.Fatal(err)
	}
	left("success", 1)
	s.Closer.Close()
	left("closed", 0)
}

func TestRollout_AnArchivedFileGoesOnAndAReplacedOneStartsOver(t *testing.T) {
	e := newRollEnv(t)
	first := good("") + string(userRow("A", 1, "a")) + "\n"
	p := e.put(day+rollName, first, 0)
	r := &RolloutResolver{Home: e.home}
	entry := NewEntry(sidR)
	read := func() RefreshResult {
		t.Helper()
		s, err := r.Resolve(context.Background(), sidR)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Closer.Close()
		return refresh(t, entry, s)
	}
	read()
	epoch, rev := entry.Epoch(), entry.Revision()

	to := e.put(archived+rollName, "", 0)
	if err := os.Rename(p, to); err != nil { // archiving renames: the inode stays
		t.Fatal(err)
	}
	p = to
	e.put(archived+rollName, first+string(userRow("B", 2, "b"))+"\n", 0) // rewritten in place: same inode, grown
	res := read()
	items := 0
	for _, ch := range entry.ChangesSince(rev) { // the earlier turn may close; its items are not sent again
		items += len(ch.Items)
	}
	if res.Reset || entry.Epoch() != epoch || items != 1 || turnsOf(entry) != 2 {
		t.Fatalf("after archiving: reset %v, %d new items, %d turns", res.Reset, items, turnsOf(entry))
	}

	if err := os.Rename(e.put(archived+"new", first, 0), p); err != nil { // another inode under the same name
		t.Fatal(err)
	}
	if res = read(); !res.Reset || entry.Epoch() == epoch || turnsOf(entry) != 1 {
		t.Fatalf("replaced: reset %v, %d turns", res.Reset, turnsOf(entry))
	}
}
