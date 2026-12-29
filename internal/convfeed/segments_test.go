package convfeed

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestHasStem(t *testing.T) {
	base := sidR + ".jsonl"
	for name, want := range map[string]bool{
		base:                                true,
		base + ".superseded-1798543966995":  true,
		base + ".superseded-1":              true,
		base + ".superseded-" + digits(20):  true,
		base + ".superseded-" + digits(21):  false,
		base + ".superseded-":               false,
		base + ".superseded-12x":            false,
		base + ".superseded--12":            false,
		base + ".superseded-１２":             false, // full-width digits
		base + ".superseded-1.superseded-2": false,
		base + ".SUPERSEDED-1":              false,
		base + ".bak":                       false,
		"x" + base:                          false,
		strings.ToUpper(base):               false,
		sidA + ".jsonl.superseded-1":        false,
		sidR + ".superseded-1":              false,
		sidR + ".jsonl/../x.jsonl":          false,
	} {
		if got := hasStem(name, base); got != want {
			t.Errorf("hasStem(%q) = %v, want %v", name, got, want)
		}
	}
}

func digits(n int) string { return strings.Repeat("7", n) }

func TestFirstStamp(t *testing.T) {
	meta := []byte(`{"type":"mode"}`)
	long := []byte(`{"type":"x","pad":"` + strings.Repeat("p", stampBytes) + `"}`)
	for name, c := range map[string]struct {
		lines [][]byte
		want  int64
	}{
		"the first row":            {[][]byte{userRow("u1", 5, "a"), userRow("u2", 1, "b")}, t0 + 5000},
		"after rows without one":   {[][]byte{meta, []byte(`not json`), []byte(`{"Timestamp":"2020-01-01T00:00:00Z"}`), userRow("u1", 7, "a")}, t0 + 7000},
		"nested ones do not count": {[][]byte{[]byte(`{"snapshot":{"timestamp":"2020-01-01T00:00:00Z"}}`), userRow("u1", 7, "a")}, t0 + 7000},
		"past the bound":           {[][]byte{long, userRow("u1", 7, "a")}, 0},
		"none":                     {[][]byte{meta}, 0},
		"an empty file":            {nil, 0},
	} {
		if got := firstStamp(newMem(c.lines...)); got != c.want*1e6 {
			t.Errorf("%s: %d, want %d", name, got, c.want)
		}
	}
}

// putAs writes a transcript (or any file) under the root at slug/name.
func (e *resEnv) putAs(slug, name string, lines ...[]byte) string {
	e.t.Helper()
	p := filepath.Join(e.root, slug, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, joinLines(lines), 0o644); err != nil {
		e.t.Fatal(err)
	}
	return p
}

// earlier resolves the session at cur and returns the text of each earlier segment, oldest first.
func (e *resEnv) earlier(r *Resolver, cur string) []string {
	e.t.Helper()
	r.Home, r.Index = e.home, fakeIndex{path: cur, ok: true}
	src, err := resolve(e.t, r)
	if err != nil {
		e.t.Fatal(err)
	}
	segs, err := r.Earlier(context.Background(), sidR, src)
	if err != nil {
		e.t.Fatal(err)
	}
	out := []string{}
	for _, s := range segs {
		b := readAll(e.t, Source{File: s.File})
		s.Closer.Close()
		for _, id := range []string{"A", "B", "C", "D"} {
			if strings.Contains(b, `"uuid":"`+id+`"`) {
				out = append(out, id)
			}
		}
	}
	return out
}

func wantList(t *testing.T, got []string, want ...string) {
	t.Helper()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v, want %v", got, want)
	}
}

const base = sidR + ".jsonl"

func TestEarlier_OrderIsByFirstRowNotByModTime(t *testing.T) {
	e := newResEnv(t)
	a := e.putAs("-one", base+".superseded-900", userRow("A", 1, "a"))
	b := e.putAs("-two", base, userRow("B", 2, "b"))
	c := e.putAs("-one", base+".superseded-100", userRow("C", 3, "c"))
	cur := e.putAs("-three", base, userRow("D", 4, "d"))
	now := time.Now()
	for i, p := range []string{cur, c, b, a} { // the oldest conversation has the newest file time
		if err := os.Chtimes(p, now, now.Add(time.Duration(i)*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	wantList(t, e.earlier(&Resolver{}, cur), "A", "B", "C")
}

func TestEarlier_WhatIsNotASegment(t *testing.T) {
	e := newResEnv(t)
	cur := e.putAs("-cur", base, userRow("D", 10, "d"))
	a := e.putAs("-a", base+".superseded-1", userRow("A", 1, "a"))
	if err := os.Link(a, filepath.Join(e.root, "-a", base+".superseded-2")); err != nil { // the same file twice
		t.Fatal(err)
	}
	if err := os.Link(cur, filepath.Join(e.root, "-a", base)); err != nil { // the current file under another name
		t.Fatal(err)
	}
	e.putAs("-b", base+".superseded-3", userRow("B", 11, "started after the current one"))
	e.putAs("-b", base+".superseded-4", userRow("B", 10, "started with the current one"))
	e.putAs("-b", base+".superseded-5", []byte(`{"type":"mode","uuid":"B"}`)) // no time at all
	e.putAs("-b", base+".superseded-x", userRow("B", 1, "not a number"))
	e.putAs("-b", sidA+".jsonl", userRow("B", 1, "another session"))
	e.putAs("-b/deeper", base, userRow("B", 1, "depth 2"))
	outside := filepath.Join(e.home, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, base), joinLines([][]byte{userRow("C", 1, "c")}), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(e.root, "-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, base), filepath.Join(e.root, "-b", base+".superseded-6")); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(e.root, "-b", base+".superseded-7"), 0o600); err != nil {
		t.Fatal(err)
	}
	wantList(t, e.earlier(&Resolver{}, cur), "A")
}

// Two files that start within one millisecond are still in order.
func TestEarlier_WithinOneMillisecond(t *testing.T) {
	e := newResEnv(t)
	at := func(id, frac string) []byte {
		return []byte(`{"type":"user","uuid":"` + id + `","timestamp":"2026-12-29T00:00:00.` + frac + `Z"}`)
	}
	cur := e.putAs("-cur", base, at("D", "000900"))
	e.putAs("-a", base+".superseded-1", at("B", "000200"))
	e.putAs("-a", base+".superseded-2", at("A", "000100"))
	wantList(t, e.earlier(&Resolver{}, cur), "A", "B")
}

// The bounds hold while the last directory is read and when the root holds no directory at all.
func TestScanDirs_BoundsAtTheEnds(t *testing.T) {
	e := newResEnv(t)
	past := func(ctx context.Context, _ string) error { <-ctx.Done(); return nil }
	if err := os.WriteFile(filepath.Join(e.root, "plain"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	ended, end := context.WithCancel(context.Background())
	end()
	r := &Resolver{Home: e.home}
	if _, err := r.scanDirs(ended, e.root, past); !errors.Is(err, context.Canceled) {
		t.Errorf("only plain files: err = %v", err)
	}
	e.put("-only", "x")
	r.LookupTime = 50 * time.Millisecond
	if n, err := r.scanDirs(context.Background(), e.root, past); n != 1 || !errors.Is(err, ErrLookupBound) {
		t.Errorf("the last visit ran past the bound: visited %d, err = %v", n, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := (&Resolver{Home: e.home}).scanDirs(ctx, e.root, func(context.Context, string) error { cancel(); return nil }); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled in the last visit: err = %v", err)
	}
}

// The newest 16 are kept, and nothing the search opened stays open.
func TestEarlier_KeepsTheNewestSegments(t *testing.T) {
	e := newResEnv(t)
	cur := e.putAs("-cur", base, userRow("D", 1000, "d"))
	for i := range maxSegments + 3 {
		e.putAs("-a", fmt.Sprintf("%s.superseded-%d", base, i), userRow(fmt.Sprintf("s%02d", i), float64(i), "x"))
	}
	r := &Resolver{Home: e.home, Index: fakeIndex{path: cur, ok: true}}
	src, err := resolve(t, r)
	if err != nil {
		t.Fatal(err)
	}
	before := openFiles(t)
	segs, err := r.Earlier(context.Background(), sidR, src)
	if err != nil || len(segs) != maxSegments {
		t.Fatalf("%d segments, err %v", len(segs), err)
	}
	if got := openFiles(t) - before; got != maxSegments {
		t.Errorf("%d files open for %d segments", got, maxSegments)
	}
	if first := readAll(t, Source{File: segs[0].File}); !strings.Contains(first, `"s03"`) {
		t.Errorf("the oldest kept one is not s03: %.80s", first)
	}
	closeSegments(segs)
	if got := openFiles(t) - before; got != 0 {
		t.Errorf("%d files left open", got)
	}
}

// openFiles counts this process's open descriptors that are regular files.
func openFiles(t *testing.T) (n int) {
	t.Helper()
	for fd := range 1024 {
		var st syscall.Stat_t
		if syscall.Fstat(fd, &st) == nil && st.Mode&syscall.S_IFMT == syscall.S_IFREG {
			n++
		}
	}
	return n
}

// A search that stops at a bound finds nothing (never half a history), says so without a path, and leaves no file open.
func TestEarlier_BoundsAndCancel(t *testing.T) {
	e := newResEnv(t)
	cur := e.putAs("-cur", base, userRow("D", 1000, "d"))
	for i := range 6 {
		e.putAs(fmt.Sprintf("-a%d", i), base+".superseded-1", userRow("A", float64(i), "x"))
	}
	src, err := resolve(t, &Resolver{Home: e.home, Index: fakeIndex{path: cur, ok: true}})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	before := openFiles(t)
	for name, r := range map[string]*Resolver{
		"directories": {Home: e.home, MaxLookupDirs: 5},
		"time":        {Home: e.home, LookupTime: time.Millisecond, onDir: func() { time.Sleep(20 * time.Millisecond) }},
		"entries":     {Home: e.home, maxEntries: 5},
	} {
		out.Reset()
		segs, err := r.Earlier(context.Background(), sidR, src)
		if !errors.Is(err, ErrLookupBound) || len(segs) != 0 {
			t.Errorf("%s: %d segments, err %v, want none and the bound", name, len(segs), err)
		}
		if s := out.String(); !strings.Contains(s, "stopped") || strings.Contains(s, sidR) || strings.Contains(s, e.root) {
			t.Errorf("%s: log %q", name, s)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	n := 0
	r := &Resolver{Home: e.home, onDir: func() {
		if n++; n == 4 {
			cancel()
		}
	}}
	if segs, err := r.Earlier(ctx, sidR, src); !errors.Is(err, context.Canceled) || segs != nil {
		t.Errorf("cancelled: %d segments, err %v", len(segs), err)
	}
	if got := openFiles(t) - before; got != 0 {
		t.Errorf("%d files left open", got)
	}
}

func TestResolve_LookupTakesTheNewestOfTwo(t *testing.T) {
	for _, newest := range []string{"-a", "-b", "-c"} {
		e := newResEnv(t)
		now := time.Now()
		for _, slug := range []string{"-a", "-b", "-c"} {
			p, at := e.put(slug, slug), now.Add(-time.Hour)
			if slug == newest {
				at = now
			}
			if err := os.Chtimes(p, at, at); err != nil {
				t.Fatal(err)
			}
		}
		e.putAs("-d", base+".superseded-1", []byte("set aside")) // newer than all, never the current one
		before := openFiles(t)
		s, err := (&Resolver{Home: e.home}).Resolve(context.Background(), sidR)
		if err != nil {
			t.Fatal(err)
		}
		if got := readAll(t, s); got != newest {
			t.Errorf("got %q, want %q", got, newest)
		}
		s.Closer.Close()
		if got := openFiles(t) - before; got != 0 {
			t.Errorf("%d files left open", got)
		}
	}
}

// A request that ends during the scan gets no answer, not the older file that happened to come first.
func TestResolve_LookupCancelledAfterAFind(t *testing.T) {
	e := newResEnv(t)
	for _, slug := range []string{"-a", "-b", "-c"} {
		e.put(slug, slug)
	}
	ctx, cancel := context.WithCancel(context.Background())
	n, before := 0, openFiles(t)
	r := &Resolver{Home: e.home, onDir: func() {
		if n++; n == 3 {
			cancel()
		}
	}}
	if _, err := r.Resolve(ctx, sidR); !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v", err)
	}
	if got := openFiles(t) - before; got != 0 {
		t.Errorf("%d files left open", got)
	}
}

func TestOpenSubagent_JoinsTheParts(t *testing.T) {
	const agent = "agent-a1.jsonl"
	e := newResEnv(t)
	cur := e.put("-cur", "x")
	open := func() (string, error) {
		f, err := (&Resolver{Home: e.home}).OpenSubagent(context.Background(), cur, sidR, "a1")
		if err != nil {
			return "", err
		}
		b, err := io.ReadAll(f)
		if cerr := f.Close(); err != nil || cerr != nil {
			t.Fatal(err, cerr)
		}
		return string(b), nil
	}
	if _, err := open(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("no file: err = %v", err)
	}
	one, two, three := userRow("A", 1, "a"), userRow("B", 2, "b"), userRow("C", 3, "c")
	// only in a set-aside directory; its number is not the transcript's
	p := e.putAs("-old", sidR+".superseded-77/subagents/"+agent, one)
	if got, err := open(); err != nil || got != string(one)+"\n" {
		t.Fatalf("one part: %q, %v", got, err)
	}
	if err := os.WriteFile(p, one, 0o644); err != nil { // the older part ends without a newline
		t.Fatal(err)
	}
	e.putAs("-cur", sidR+"/subagents/"+agent, three)
	e.putAs("-old", sidR+".superseded-5/subagents/"+agent, two)
	e.putAs("-old", sidR+".superseded-x/subagents/"+agent, userRow("X", 1, "x"))
	e.putAs("-old", sidR+"/subagents/agent-a2.jsonl", userRow("X", 1, "another agent"))
	before := openFiles(t)
	if got, err := open(); err != nil || got != string(joinLines([][]byte{one, two, three})) {
		t.Fatalf("three parts: %q, %v", got, err)
	}
	f, err := (&Resolver{Home: e.home}).OpenSubagent(context.Background(), cur, sidR, "a1")
	if err != nil {
		t.Fatal(err)
	}
	f.Close() // before anything was read
	if got := openFiles(t) - before; got != 0 {
		t.Errorf("%d files left open", got)
	}
}

// The newline goes after what was handed out, whatever the file holds by then.
func TestJoined_NewlineFollowsWhatWasRead(t *testing.T) {
	e := newResEnv(t)
	var ps parts
	for i, text := range []string{"one", "two\n", "", "three"} {
		f, err := os.Open(e.putAs("-a", fmt.Sprint(i), []byte(text)))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f.Name(), []byte(text), 0o644); err != nil { // putAs ends every line
			t.Fatal(err)
		}
		ps = append(ps, part{f: f})
	}
	j := newJoined(ps)
	defer j.Close()
	first := make([]byte, 3)
	if _, err := io.ReadFull(j, first); err != nil || string(first) != "one" {
		t.Fatal(string(first), err)
	}
	if err := os.Truncate(ps[0].f.Name(), 0); err != nil {
		t.Fatal(err)
	}
	if rest, err := io.ReadAll(j); err != nil || string(rest) != "\ntwo\nthree" {
		t.Fatalf("rest %q, %v", rest, err)
	}
}

// A search cut short still gives the part beside the current transcript: what it gave before parts were joined.
func TestOpenSubagent_BoundKeepsTheCurrentPart(t *testing.T) {
	e := newResEnv(t)
	cur := e.put("-cur", "x")
	e.putAs("-cur", sidR+"/subagents/agent-a1.jsonl", userRow("B", 2, "b"))
	r := &Resolver{Home: e.home, LookupTime: time.Nanosecond}
	f, err := r.OpenSubagent(context.Background(), cur, sidR, "a1")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if b, _ := io.ReadAll(f); !strings.Contains(string(b), `"B"`) {
		t.Fatalf("got %q", b)
	}
}
