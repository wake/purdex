package convfeed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

func uid(n int) string { return fmt.Sprintf("%08x-1111-4222-8333-444444444444", n) }

// turns is finished turns from to to-1: a question and an answer each, with real uuids.
func turns(from, to int) (rows [][]byte) {
	for i := from; i < to; i++ {
		rows = append(rows, userRow(uid(2*i), float64(2*i), fmt.Sprintf("question %d", i)), assistantText(uid(2*i+1), float64(2*i+1), fmt.Sprintf("answer %d", i)))
	}
	return rows
}

type countCloser struct{ n int }

func (c *countCloser) Close() error { c.n++; return nil }

// split is a conversation in several files: the earlier ones, and the current one.
type split struct {
	earlier []*memFile
	cur     *memFile
	id      string
	err     error // what the search gives instead
	scans   int
	closed  countCloser
	life    context.Context
}

func (s *split) source() Source {
	return Source{File: s.cur, Identity: s.id, Live: true, Lifetime: s.life, Earlier: func(context.Context) ([]Segment, error) {
		s.scans++
		if s.err != nil {
			return nil, s.err
		}
		var out []Segment
		for i, f := range s.earlier {
			out = append(out, Segment{File: f, Identity: fmt.Sprint("e", i), Closer: &s.closed})
		}
		return out, nil
	}}
}

func model(t *testing.T, e *Entry) string {
	t.Helper()
	e.mu.Lock()
	defer e.mu.Unlock()
	b, err := json.Marshal(e.conv())
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// whole is the model the rows give when they are one file.
func whole(t *testing.T, rows ...[]byte) string {
	t.Helper()
	e := NewEntry(sidA)
	refresh(t, e, src(newMem(rows...), "whole", true))
	return model(t, e)
}

func wantModel(t *testing.T, e *Entry, rows ...[]byte) {
	t.Helper()
	if got, want := model(t, e), whole(t, rows...); got != want {
		t.Fatalf("got  %.600s\nwant %.600s", got, want)
	}
}

func rowsOf(parts ...[][]byte) (out [][]byte) {
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func TestJoinedEntry_IsTheWholeConversationAndGoesOn(t *testing.T) {
	a, b, c := turns(0, 3), turns(3, 5), turns(5, 7)
	s := &split{earlier: []*memFile{newMem(a...), newMem(b...)}, cur: newMem(rowsOf(a[4:], c)...), id: "cur"} // cur opens with copies
	s.earlier[0].AppendRaw([]byte(`{"type":"user","uuid":"cut`))                                              // a row cut short
	e := NewEntry(sidA)
	if r := refresh(t, e, s.source()); r.Reset || !r.Changed {
		t.Errorf("first read: %+v", r)
	}
	wantModel(t, e, rowsOf(a, b, c)...)
	if s.closed.n != 2 {
		t.Errorf("closed %d of 2", s.closed.n)
	}

	// the earlier files are not needed any more; what is appended arrives as an increment of the same epoch
	epoch, rev := e.Epoch(), e.Revision()
	s.earlier = nil
	d := turns(7, 8)
	s.cur.Append(d[0])
	s.cur.AppendRaw(d[1][:20])
	if r := refresh(t, e, s.source()); r.Reset || e.Epoch() != epoch {
		t.Fatalf("append: %+v", r)
	}
	if ch := e.ChangesSince(rev); len(ch) != 2 || ch[1].Turn.Index != 7 {
		t.Fatalf("changes %+v", ch)
	}
	s.cur.AppendRaw(append(append([]byte{}, d[1][20:]...), '\n'))
	refresh(t, e, s.source())
	wantModel(t, e, rowsOf(a, b, c, d)...)
	if s.scans != 1 {
		t.Errorf("searched %d times in one epoch", s.scans)
	}
}

func TestJoinedEntry_EarlierFileWithoutACompleteRow(t *testing.T) {
	half := &memFile{b: []byte(`{"type":"us`)}
	s := &split{earlier: []*memFile{half, newMem(turns(0, 2)...), {}}, cur: newMem(turns(2, 3)...), id: "cur"}
	e := NewEntry(sidA)
	refresh(t, e, s.source())
	wantModel(t, e, turns(0, 3)...)
}

// The size and fingerprint checks look at the current file only, at its own offsets.
func TestJoinedEntry_RestartsWhenTheCurrentFileIsNotWhatWasRead(t *testing.T) {
	old := turns(0, 4)
	for name, change := range map[string]func(s *split) [][]byte{
		"shorter": func(s *split) [][]byte { s.cur.Set(joinLines(turns(4, 5))); return turns(4, 5) },
		"rewritten longer": func(s *split) [][]byte {
			r := rowsOf(turns(20, 23))
			s.cur.Set(joinLines(r))
			return r
		},
		"another file": func(s *split) [][]byte { s.id, s.cur = "new", newMem(turns(9, 12)...); return turns(9, 12) },
	} {
		s := &split{earlier: []*memFile{newMem(old...)}, cur: newMem(turns(4, 6)...), id: "cur"}
		e := NewEntry(sidA)
		refresh(t, e, s.source())
		if r := refresh(t, e, s.source()); r.Reset || r.Changed {
			t.Errorf("%s: an unchanged file: %+v", name, r)
		}
		epoch := e.Epoch()
		now := change(s)
		if r := refresh(t, e, s.source()); !r.Reset || e.Epoch() == epoch {
			t.Errorf("%s: %+v", name, r)
		}
		wantModel(t, e, rowsOf(old, now)...)
	}
}

// The fingerprint never reaches back into the earlier file, however little the current one holds.
func TestJoinedEntry_AShortCurrentFileIsNotReadAgain(t *testing.T) {
	short := []byte(`{"timestamp":"2027-01-01T00:00:00Z"}`)
	for name, cur := range map[string]*memFile{"one short row": newMem(short), "no complete row": {b: short}} {
		s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: cur, id: "cur"}
		e := NewEntry(sidA)
		refresh(t, e, s.source())
		if r := refresh(t, e, s.source()); r.Reset || s.scans != 1 {
			t.Errorf("%s: %+v, %d searches", name, r, s.scans)
		}
		wantModel(t, e, turns(0, 2)...)
	}
}

// The session moves while it is followed: the file followed so far becomes the earlier one.
func TestJoinedEntry_TheFollowedFileBecomesTheEarlierOne(t *testing.T) {
	a, b := turns(0, 3), turns(3, 4)
	s := &split{cur: newMem(a...), id: "old"}
	e := NewEntry(sidA)
	refresh(t, e, s.source())
	epoch := e.Epoch()

	// the new file has no timestamp yet: it cannot be told which came first, so it is read alone and not searched for
	s.earlier, s.cur, s.id = []*memFile{s.cur}, newMem(customTitle("moved")), "new"
	if r := refresh(t, e, s.source()); !r.Reset {
		t.Fatalf("%+v", r)
	}
	if s.scans != 1 || turnsOf(e) != 0 {
		t.Fatalf("%d searches, %d turns before the first timestamp", s.scans, turnsOf(e))
	}
	s.cur.Append(b...)
	if r := refresh(t, e, s.source()); !r.Reset || e.Epoch() == epoch {
		t.Fatalf("%+v", r)
	}
	wantModel(t, e, rowsOf(a, [][]byte{customTitle("moved")}, b)...)
	if refresh(t, e, s.source()); s.scans != 2 {
		t.Errorf("%d searches", s.scans)
	}
}

func TestJoinedEntry_ASearchThatFailsChangesNothing(t *testing.T) {
	s := &split{cur: newMem(turns(0, 2)...), id: "old"}
	e := NewEntry(sidA)
	refresh(t, e, s.source())
	cursor, before := e.Cursor(), model(t, e)
	s.cur, s.id, s.err = newMem(turns(2, 3)...), "new", context.Canceled
	if _, err := e.Refresh(context.Background(), s.source()); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if e.Cursor() != cursor || model(t, e) != before {
		t.Fatal("the entry moved")
	}
	s.err, s.earlier = nil, []*memFile{newMem(turns(0, 2)...)}
	refresh(t, e, s.source())
	wantModel(t, e, turns(0, 3)...)
}

// However long the file is, without a timestamp it is not known to be the first; and what was shown before the first one
// (here nothing at all) is replaced, not added to.
func TestJoinedEntry_WaitsForTheFirstTimestamp(t *testing.T) {
	for name, start := range map[string][]byte{"an empty file": nil, "1 MiB of a first row": bytes.Repeat([]byte{' '}, stampBytes-1000)} {
		s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: &memFile{b: start}, id: "cur"}
		e := NewEntry(sidA)
		refresh(t, e, s.source())
		epoch := e.Epoch()
		s.cur.AppendRaw(joinLines(turns(2, 3)))
		if r := refresh(t, e, s.source()); s.scans != 1 || !r.Reset || e.Epoch() == epoch {
			t.Errorf("%s: %d searches, %+v", name, s.scans, r)
		}
		wantModel(t, e, turns(0, 3)...)
	}
	// 1 MiB and more of rows without a timestamp
	s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(bytes.Repeat([]byte{' '}, stampBytes)), id: "cur"}
	if refresh(t, NewEntry(sidA), s.source()); s.scans != 0 {
		t.Errorf("%d searches without a timestamp", s.scans)
	}
}

// A gap in what is appended later: the earlier files are read again too, not lost.
func TestJoinedEntry_AGapAfterTheJoinLosesNothing(t *testing.T) {
	s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(turns(2, 3)...), id: "before", err: ErrLookupBound}
	e := NewEntry(sidA)
	refresh(t, e, s.source())
	s.id, s.err = "cur", nil // a search at its bound, then another file and a search that is not: no wait is left over
	refresh(t, e, s.source())
	s.cur.Append(turns(3, 4)...)
	e.feedHook = func(int64, []byte) ([]ccnorm.Change, error) { // once: a second try of the current file alone would succeed
		e.feedHook = nil
		return nil, ccnorm.ErrGap
	}
	if _, err := e.Refresh(context.Background(), s.source()); !errors.Is(err, ccnorm.ErrGap) {
		t.Fatal(err)
	}
	wantEmpty(t, e)
	refresh(t, e, s.source())
	wantModel(t, e, turns(0, 4)...)
}

// A search cut short is not "there are none": the current file is shown, and the search is tried again later.
func TestJoinedEntry_ASearchAtItsBoundIsTriedAgain(t *testing.T) {
	s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(turns(2, 3)...), id: "cur", err: ErrLookupBound}
	e := NewEntry(sidA)
	refresh(t, e, s.source())
	wantModel(t, e, turns(2, 3)...)
	s.err = nil
	s.cur.Append(turns(3, 4)...)
	if r := refresh(t, e, s.source()); r.Reset || s.scans != 1 {
		t.Fatalf("at once: %+v, %d searches", r, s.scans)
	}
	e.searchAt = time.Now()
	if r := refresh(t, e, s.source()); !r.Reset || s.scans != 2 {
		t.Fatalf("later: %+v, %d searches", r, s.scans)
	}
	wantModel(t, e, turns(0, 4)...)
	if refresh(t, e, s.source()); s.scans != 2 {
		t.Errorf("%d searches", s.scans)
	}
}

// The request's end does not stop a read of several files; the daemon's does, and leaves nothing.
func TestJoinedEntry_OnlyTheLifetimeEndsTheRead(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(turns(2, 3)...), id: "cur"}
	s.earlier[0].onRead = func(int) { cancel() }
	e := NewEntry(sidA)
	if _, err := e.Refresh(ctx, s.source()); err != nil {
		t.Fatal(err)
	}
	wantModel(t, e, turns(0, 3)...)

	life, stop := context.WithCancel(context.Background())
	s.life, s.closed.n = life, 0
	s.earlier[0].onRead = func(int) { stop() }
	e = NewEntry(sidA)
	if _, err := e.Refresh(context.Background(), s.source()); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	wantEmpty(t, e)
	if s.closed.n != 1 {
		t.Error("the earlier file was left open")
	}
}

func wantEmpty(t *testing.T, e *Entry) {
	t.Helper()
	if n := turnsOf(e); n != 0 || e.norm.Next() != 0 || e.identity != "" || e.segBase != 0 {
		t.Fatalf("%d turns, next %d, identity %q, base %d: a read that failed left something", n, e.norm.Next(), e.identity, e.segBase)
	}
}

// A file cut while it is read: nothing stays, and the next read starts over.
func TestJoinedEntry_AFailedReadLeavesNothing(t *testing.T) {
	for _, which := range []string{"earlier", "current"} {
		s := &split{earlier: []*memFile{newMem(turns(0, 2)...), newMem(turns(2, 3)...)}, cur: newMem(turns(3, 4)...), id: "cur"}
		f, readsBefore := s.earlier[1], 0
		if which == "current" {
			f, readsBefore = s.cur, 1 // its first timestamp
		}
		full := f.bytes()
		f.onRead = func(n int) {
			if n > readsBefore {
				f.Set(nil)
			}
		}
		e := NewEntry(sidA)
		if _, err := e.Refresh(context.Background(), s.source()); !errors.Is(err, ErrFileChanged) {
			t.Fatalf("%s: err = %v", which, err)
		}
		wantEmpty(t, e)
		if s.closed.n != 2 {
			t.Errorf("%s: closed %d of 2", which, s.closed.n)
		}
		f.onRead = nil
		f.Set(full)
		refresh(t, e, s.source())
		wantModel(t, e, turns(0, 4)...)
	}
}

func TestJoinedEntry_GapReadsAllAgainOnce(t *testing.T) {
	for _, gapAt := range []int{2, 5} { // a row of the earlier file (4 rows), a row of the current one
		for _, times := range []int{1, 2} {
			s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(turns(2, 3)...), id: "cur"}
			e := NewEntry(sidA)
			row, left := 0, times
			e.feedHook = func(off int64, line []byte) ([]ccnorm.Change, error) {
				if row++; row >= gapAt && left > 0 {
					row, left = 0, left-1
					return nil, ccnorm.ErrGap
				}
				return e.norm.Feed(off, line)
			}
			_, err := e.Refresh(context.Background(), s.source())
			if times == 2 {
				if !errors.Is(err, ccnorm.ErrGap) {
					t.Fatalf("two gaps: %v", err)
				}
				wantEmpty(t, e)
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			e.feedHook = nil
			wantModel(t, e, turns(0, 3)...)
			if s.closed.n != 1 {
				t.Errorf("closed %d times", s.closed.n)
			}
		}
	}
}

// Real files, through the Resolver.
func TestJoinedEntry_ThroughTheResolver(t *testing.T) {
	e := newResEnv(t)
	a, b := turns(0, 2), turns(2, 4)
	old := e.putAs("-old", base+".superseded-5", a...)
	cur := e.putAs("-new", base, rowsOf(a[2:], b)...)
	r := &Resolver{Home: e.home, Index: fakeIndex{path: cur, ok: true}}
	s, err := resolve(t, r)
	if err != nil {
		t.Fatal(err)
	}
	s.Live = true
	before := openFiles(t)
	en := NewEntry(sidA)
	refresh(t, en, s)
	if got := openFiles(t); got != before {
		t.Errorf("%d files open, %d before", got, before)
	}
	wantModel(t, en, turns(0, 4)...)
	if err := os.Remove(old); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(filepath.Join(e.root, "-new", base), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.Write(joinLines(turns(4, 5)))
	f.Close()
	s2, err := resolve(t, r)
	if err != nil {
		t.Fatal(err)
	}
	s2.Live = true
	if r := refresh(t, en, s2); r.Reset {
		t.Errorf("%+v", r)
	}
	wantModel(t, en, turns(0, 5)...)
	if strings.Contains(model(t, en), "superseded") {
		t.Error("a path in the model")
	}
}
