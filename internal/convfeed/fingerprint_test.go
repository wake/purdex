package convfeed

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// wholeLineFingerprint is rollFingerprint as it was when it copied the whole line: the reference the entry's
// fingerprint is compared with after every line.
func wholeLineFingerprint(fp []byte, fpEnd, off int64, line []byte, end int64) ([]byte, int64) {
	if fpEnd != off {
		fp = nil
	}
	buf := make([]byte, 0, len(fp)+len(line)+1)
	buf = append(buf, fp...)
	buf = append(buf, line...)
	buf = append(buf, '\n')
	if len(buf) > fingerprintBytes {
		buf = buf[len(buf)-fingerprintBytes:]
	}
	return buf, end
}

// fpTrack runs the reference beside an entry. It samples on entering the feed hook (the state after the line before),
// on Size() (called before the next file) and when the caller asks.
type fpTrack struct {
	t       *testing.T
	e       *Entry
	fp      []byte
	end     int64
	epoch   string
	segBase int64
	perFile []int // lines compared, per file and epoch
	dropped []int // the length of the fingerprint a change of file or epoch left behind
	gaps    int   // lines that came after bytes that were not fed (a skipped line)
}

func newFPTrack(t *testing.T) *fpTrack {
	r := &fpTrack{t: t, e: NewEntry(sidA)}
	r.e.feedHook = func(off int64, line []byte) ([]ccnorm.Change, error) {
		e := r.e
		if e.epoch != r.epoch || e.segBase != r.segBase {
			if r.epoch != "" {
				r.dropped = append(r.dropped, len(r.fp))
			}
			r.epoch, r.segBase, r.fp, r.end = e.epoch, e.segBase, nil, 0
			r.perFile = append(r.perFile, 0)
		}
		r.check()
		if r.end > 0 && off > r.end {
			r.gaps++
		}
		changes, err := e.norm.Feed(off, line)
		if err == nil {
			r.fp, r.end = wholeLineFingerprint(r.fp, r.end, off, line, e.norm.Next())
			r.perFile[len(r.perFile)-1]++
		}
		return changes, err
	}
	return r
}

func (r *fpTrack) lines() (n int) {
	for _, c := range r.perFile {
		n += c
	}
	return n
}

func (r *fpTrack) check() {
	r.t.Helper()
	if !bytes.Equal(r.e.fp, r.fp) || r.e.fpEnd != r.end {
		r.t.Fatalf("after %d lines: fingerprint %q ending %d, the whole-line one is %q ending %d", r.lines(), r.e.fp, r.e.fpEnd, r.fp, r.end)
	}
}

type sampledFile struct {
	File
	r *fpTrack
}

func (f sampledFile) Size() (int64, error) {
	if f.r.epoch == f.r.e.epoch && f.r.segBase == f.r.e.segBase {
		f.r.check()
	}
	return f.File.Size()
}

func (r *fpTrack) src(m *memFile) Source { return Source{File: sampledFile{m, r}, Identity: "f1"} }

// read refreshes from m and compares the state the last line left.
func (r *fpTrack) read(m *memFile) RefreshResult {
	r.t.Helper()
	res := refresh(r.t, r.e, r.src(m))
	r.check()
	return res
}

func (r *fpTrack) wantLines(want int) {
	r.t.Helper()
	if got := r.lines(); got != want || want == 0 {
		r.t.Fatalf("compared %d lines, want %d", got, want)
	}
	r.t.Logf("compared %d lines", want)
}

// letters is a line of n random letters, so that any wrong slice of it differs.
func letters(rng *rand.Rand, n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = 'a' + byte(rng.IntN(26))
	}
	return b
}

func testRand() *rand.Rand { return rand.New(rand.NewPCG(4337, 64)) }

func TestFingerprint_MatchesWholeLine_Fixtures(t *testing.T) {
	inputs, err := filepath.Glob(filepath.Join(fixtureRoot, "*", "input.jsonl"))
	if err != nil || len(inputs) == 0 {
		t.Fatalf("no fixtures under %s (%v)", fixtureRoot, err)
	}
	for _, in := range inputs {
		t.Run(filepath.Base(filepath.Dir(in)), func(t *testing.T) {
			input, err := os.ReadFile(in)
			if err != nil {
				t.Fatal(err)
			}
			m := &memFile{}
			m.AppendRaw(input)
			r := newFPTrack(t)
			r.read(m)
			r.wantLines(bytes.Count(input, []byte{'\n'}))
		})
	}
}

func TestFingerprint_MatchesWholeLine_Lengths(t *testing.T) {
	rng := testRand()
	var random, edges, short [][]byte
	for i := range 2000 {
		n := rng.IntN(131)
		if i%97 == 0 {
			n = 2000 + rng.IntN(6000)
		}
		random = append(random, letters(rng, n))
	}
	for _, n := range []int{62, 63, 64, 65, 0} {
		edges = append(edges, letters(rng, 100), letters(rng, n), letters(rng, 5), letters(rng, n), letters(rng, n))
	}
	for i := range 80 { // it takes many of these to fill the fingerprint
		short = append(short, letters(rng, i%4))
	}
	short = append(short, nil, nil, letters(rng, 1))
	for name, lines := range map[string][][]byte{"random": random, "edges": edges, "short and empty": short} {
		t.Run(name, func(t *testing.T) {
			r := newFPTrack(t)
			r.read(newMem(lines...))
			r.wantLines(len(lines))
		})
	}
}

func TestFingerprint_MatchesWholeLine_UnterminatedThenCompleted(t *testing.T) {
	rng := testRand()
	tail := letters(rng, 300)
	m := newMem(letters(rng, 200), letters(rng, 10))
	m.AppendRaw(tail[:150])
	r := newFPTrack(t)
	r.read(m)
	r.wantLines(2)
	m.AppendRaw(append(tail[150:], '\n'))
	m.Append(letters(rng, 7))
	if res := r.read(m); res.Reset {
		t.Fatal("the second refresh started over")
	}
	r.wantLines(4)
}

func TestFingerprint_MatchesWholeLine_SkippedLine(t *testing.T) {
	rng := testRand()
	big := bytes.Repeat([]byte{'A'}, maxLine+1)
	r := newFPTrack(t)
	r.read(newMem(letters(rng, 200), letters(rng, 100), big, letters(rng, 9), letters(rng, 100)))
	r.wantLines(4)
	if got := r.e.norm.(*ccnorm.Normalizer).Stats().Skipped["line:oversize"]; r.gaps != 1 || got != 1 {
		t.Fatalf("gaps %d, Skipped[line:oversize] %d, want 1 and 1", r.gaps, got)
	}
}

// stampedFiles is three files of one conversation, their rows timestamped (without that no earlier file is looked for).
func stampedFiles() []*memFile {
	lines := idle(6)
	return []*memFile{newMem(lines[:4]...), newMem(lines[4:6]...), newMem(lines[6:]...)}
}

func TestFingerprint_MatchesWholeLine_EarlierFiles(t *testing.T) {
	files := stampedFiles()
	r := newFPTrack(t)
	called := 0
	s := r.src(files[2])
	s.Earlier = func(context.Context) (segs []Segment, _ error) {
		called++
		for _, m := range files[:2] {
			segs = append(segs, Segment{File: sampledFile{m, r}, Closer: io.NopCloser(nil)})
		}
		return segs, nil
	}
	refresh(t, r.e, s)
	r.check()
	before := int64(len(files[0].bytes()) + len(files[1].bytes()))
	if called != 1 || r.e.segBase != before || !slices.Equal(r.perFile, []int{4, 2, 6}) || !slices.Equal(r.dropped, []int{64, 64}) {
		t.Fatalf("Earlier called %d, segBase %d (want %d), lines per file %v, fingerprints left behind %v", called, r.e.segBase, before, r.perFile, r.dropped)
	}
	r.wantLines(12)
}

// Refresh takes no sample between the last earlier file and the current one, so this walks readAll's order itself.
func TestFingerprint_MatchesWholeLine_EverySegmentEnd(t *testing.T) {
	files := stampedFiles()
	r := newFPTrack(t)
	for i, m := range files {
		size, _ := m.Size()
		r.e.segment(i < len(files)-1)
		if err := r.e.feedFrom(context.Background(), m, size); err != nil {
			t.Fatal(err)
		}
		r.check()
		if len(r.e.fp) == 0 {
			t.Fatalf("file %d left no fingerprint", i)
		}
	}
	r.wantLines(12)
}

func TestFingerprint_MatchesWholeLine_NewEpoch(t *testing.T) {
	rng := testRand()
	m := newMem(letters(rng, 200), letters(rng, 100))
	r := newFPTrack(t)
	r.read(m)
	epoch, left := r.e.epoch, len(r.e.fp)
	other := newMem(letters(rng, 200), letters(rng, 100), letters(rng, 30))
	m.Set(other.bytes())
	res := r.read(m)
	if !res.Reset || r.e.epoch == epoch || left == 0 || !slices.Equal(r.perFile, []int{2, 3}) {
		t.Fatalf("Reset %v, same epoch %v, fingerprint before %d bytes, lines %v", res.Reset, r.e.epoch == epoch, left, r.perFile)
	}
	r.wantLines(5)
}

func TestFingerprint_MatchesWholeLine_ReadCutShort(t *testing.T) {
	rng := testRand()
	var lines [][]byte
	for range 3 * chunkBytes / 1000 {
		lines = append(lines, letters(rng, 999))
	}
	whole := chunkBytes / 1000 // the lines that end inside the first chunk
	for name, c := range map[string]struct {
		want error
		cut  func(m *memFile, cancel context.CancelFunc) func(int)
	}{
		"cancelled": {context.Canceled, func(_ *memFile, cancel context.CancelFunc) func(int) {
			return func(int) { cancel() }
		}},
		"short read": {ErrFileChanged, func(m *memFile, _ context.CancelFunc) func(int) {
			return func(n int) {
				if n == 2 {
					m.Set(m.bytes()[:chunkBytes])
				}
			}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			m := newMem(lines...)
			m.onRead = c.cut(m, cancel)
			r := newFPTrack(t)
			if _, err := r.e.Refresh(ctx, r.src(m)); !errors.Is(err, c.want) {
				t.Fatalf("err = %v, want %v", err, c.want)
			}
			r.check()
			r.wantLines(whole)
			if r.e.fpEnd != int64(whole*1000) {
				t.Fatalf("fpEnd %d, want %d", r.e.fpEnd, whole*1000)
			}
		})
	}
}

// A fingerprint that is a slice of a buffer holding the whole line would keep the line alive with the entry. cap(fp)
// cannot tell (slicing off the front shrinks it too), so this weighs what the heap holds after the read.
func TestFingerprint_KeepsNoCopyOfTheLine(t *testing.T) {
	const length = 1 << 20
	m := newMem(bytes.Repeat([]byte{'x'}, length))
	e := NewEntry(sidA)
	heap := func() int64 {
		var s runtime.MemStats
		runtime.GC()
		runtime.GC() // the second empties the pools
		runtime.ReadMemStats(&s)
		return int64(s.HeapAlloc)
	}
	before := heap()
	refresh(t, e, src(m, "f1", false))
	kept := heap() - before
	if size, _ := m.Size(); e.fpEnd != size {
		t.Fatalf("fpEnd %d, want the file size %d", e.fpEnd, size)
	}
	t.Logf("the entry keeps %d KiB", kept>>10)
	if kept > length/2 {
		t.Fatalf("the entry keeps %d KiB after a %d KiB line: the line is still held", kept>>10, length>>10)
	}
	runtime.KeepAlive(m)
	runtime.KeepAlive(e)
}
