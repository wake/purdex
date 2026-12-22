package fs

import (
	"io/fs"
	"os"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// fakeInfo is an os.FileInfo whose Sys is nil, so stampOf reads (mtime ns, 0, size).
type fakeInfo struct {
	size  int64
	mtime time.Time
	dir   bool
}

func (f fakeInfo) Name() string       { return "x" }
func (f fakeInfo) Size() int64        { return f.size }
func (f fakeInfo) Mode() os.FileMode  { return 0o644 }
func (f fakeInfo) ModTime() time.Time { return f.mtime }
func (f fakeInfo) IsDir() bool        { return f.dir }
func (f fakeInfo) Sys() any           { return nil }

// fakeDisk is the stat the watcher sees: a path maps to info, or to an error.
type fakeDisk struct {
	mu    sync.Mutex
	files map[string]os.FileInfo
	errs  map[string]error
	calls map[string]int
}

func newFakeDisk() *fakeDisk {
	return &fakeDisk{files: map[string]os.FileInfo{}, errs: map[string]error{}, calls: map[string]int{}}
}

func (d *fakeDisk) put(p string, size int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.errs, p)
	d.files[p] = fakeInfo{size: size, mtime: time.Unix(1000, 0)}
}

func (d *fakeDisk) fail(p string, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.files, p)
	d.errs[p] = err
}

func (d *fakeDisk) stat(p string) (os.FileInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls[p]++
	if err := d.errs[p]; err != nil {
		return nil, err
	}
	if fi, ok := d.files[p]; ok {
		return fi, nil
	}
	return nil, &fs.PathError{Op: "stat", Path: p, Err: fs.ErrNotExist}
}

func (d *fakeDisk) count(p string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls[p]
}

// testWatcher is a watcher over a fake disk with a clock the test advances by hand.
func testWatcher(t *testing.T) (*watcher, *fakeDisk, *time.Time) {
	t.Helper()
	d := newFakeDisk()
	now := time.Unix(10_000, 0)
	w := newWatcher()
	w.stat = d.stat
	return w, d, &now
}

func tick(now *time.Time) time.Time { *now = now.Add(500 * time.Millisecond); return *now }

// step is one period whose looks come back at once.
func (w *watcher) step(now time.Time) []watchFile { return w.apply(w.look(now), now) }

func states(fs []watchFile) []string {
	var out []string
	for _, f := range fs {
		out = append(out, f.Path+"="+f.State)
	}
	return out
}

func TestWatch_NewSubscribeSettlesThenSendsOnce(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 5)
	files, err := w.set("c1", []string{"/a"}, *now)
	require.NoError(t, err)
	assert.Equal(t, []string{"/a=settling"}, states(files))
	assert.Empty(t, files[0].Stamp)
	assert.Empty(t, w.step(tick(now)), "the first look is not yet two equal looks")
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, "ok", got[0].State)
	assert.Equal(t, int64(5), *got[0].Size)
	assert.Equal(t, int64(1_000_000), *got[0].Mtime, "milliseconds, as /api/fs/stat gives them")
	assert.NotEmpty(t, got[0].Stamp)
	assert.Empty(t, w.step(tick(now)))
}

func TestWatch_RenewalAnswersOkWithSameStampAndSendsNothing(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 5)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	sent := w.step(tick(now))
	require.Len(t, sent, 1)
	files, err := w.set("c1", []string{"/a"}, tick(now))
	require.NoError(t, err)
	require.Len(t, files, 1)
	assert.Equal(t, "ok", files[0].State)
	assert.Equal(t, sent[0].Stamp, files[0].Stamp)
	assert.Empty(t, w.step(tick(now)))
}

func TestWatch_ChangeSendsOnSecondEqualLookAndCapsAtFiveSeconds(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	w.step(tick(now))
	d.put("/a", 2)
	assert.Empty(t, w.step(tick(now)), "the step that sees the change does not send")
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, int64(2), *got[0].Size)

	// A file that keeps changing is sent as it stands every 5 s.
	size := int64(10)
	var sentAt []time.Duration
	start := *now
	for i := 0; i < 24; i++ {
		size++
		d.put("/a", size)
		if g := w.step(tick(now)); len(g) > 0 {
			sentAt = append(sentAt, now.Sub(start))
		}
	}
	require.GreaterOrEqual(t, len(sentAt), 2)
	// The cap counts from the first look that differed, so one period more than 5 s after the previous send.
	assert.Equal(t, 5500*time.Millisecond, sentAt[0])
	assert.Equal(t, 5500*time.Millisecond, sentAt[1]-sentAt[0])
}

func TestWatch_RenewalMidChangeSettlesAndOwesAnEvent(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	w.step(tick(now))
	d.put("/a", 2)
	w.step(tick(now)) // seen B, not stable
	files, _ := w.set("c1", []string{"/a"}, tick(now))
	assert.Equal(t, []string{"/a=settling"}, states(files))
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, int64(2), *got[0].Size)

	// Settled back to what was last sent: the event is still owed.
	d.put("/a", 3)
	w.step(tick(now))
	w.set("c1", []string{"/a"}, tick(now)) // settling, owes
	d.put("/a", 2)
	w.step(tick(now))
	got = w.step(tick(now))
	require.Len(t, got, 1, "owed event even though the state equals the last one sent")
	assert.Equal(t, int64(2), *got[0].Size)
}

func TestWatch_MissingErrorDirectory(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	d.fail("/perm", fs.ErrPermission)
	d.mu.Lock()
	d.files["/dir"] = fakeInfo{dir: true, mtime: time.Unix(5, 0)}
	d.mu.Unlock()
	w.set("c1", []string{"/a", "/perm", "/dir"}, *now)
	w.step(tick(now))
	got := w.step(tick(now))
	assert.Equal(t, []string{"/a=ok", "/dir=ok", "/perm=error"}, states(got))

	d.fail("/a", fs.ErrNotExist)
	w.step(tick(now))
	got = w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, "missing", got[0].State)
	assert.Nil(t, got[0].Size)
	assert.Nil(t, got[0].Mtime)
	assert.Empty(t, got[0].Stamp)

	d.put("/a", 1)
	w.step(tick(now))
	got = w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, "ok", got[0].State)

	// Neither has a stamp: an error that turns into a missing file is still a change.
	d.fail("/perm", fs.ErrNotExist)
	w.step(tick(now))
	assert.Equal(t, []string{"/perm=missing"}, states(w.step(tick(now))))
}

func TestWatch_ENOTDIRIsMissingOtherErrorsAreError(t *testing.T) {
	w, d, now := testWatcher(t)
	d.fail("/f/b", &fs.PathError{Op: "stat", Path: "/f/b", Err: syscall.ENOTDIR})
	d.fail("/io", &fs.PathError{Op: "stat", Path: "/io", Err: syscall.EIO})
	w.set("c1", []string{"/f/b", "/io"}, *now)
	w.step(tick(now))
	assert.Equal(t, []string{"/f/b=missing", "/io=error"}, states(w.step(tick(now))))
}

func TestWatch_ReplacingAListAndSharedPaths(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	d.put("/b", 1)
	w.set("c1", []string{"/a", "/b"}, *now)
	w.set("c2", []string{"/a"}, *now)
	w.step(tick(now))
	w.set("c1", []string{"/a"}, *now)
	before := d.count("/b")
	w.step(tick(now))
	assert.Equal(t, before, d.count("/b"), "a dropped path is no longer stat-ed")

	w.set("c1", nil, *now) // c2 still wants /a
	aBefore := d.count("/a")
	w.step(tick(now))
	w.step(tick(now))
	assert.Greater(t, d.count("/a"), aBefore)
	d.put("/a", 9)
	w.step(tick(now))
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, "/a", got[0].Path)
}

func TestWatch_ResubscribingAfterCancelStartsOver(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	require.Len(t, w.step(tick(now)), 1) // confirmed at size 1
	w.set("c1", nil, tick(now))
	d.put("/a", 2) // changes while nobody watches, and no period runs
	*now = now.Add(time.Hour)
	files, err := w.set("c1", []string{"/a"}, *now)
	require.NoError(t, err)
	assert.Equal(t, []string{"/a=settling"}, states(files), "not what the file was an hour ago")
	w.step(tick(now))
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, int64(2), *got[0].Size)
}

func TestWatch_LeaseExpiry(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	d.put("/b", 1)
	w.set("gone", []string{"/a"}, *now)
	w.set("kept", []string{"/b"}, *now)
	w.step(tick(now))
	*now = now.Add(40 * time.Second)
	w.set("kept", []string{"/b"}, *now)
	*now = now.Add(30 * time.Second) // gone: 70 s, kept: 30 s
	aBefore, bBefore := d.count("/a"), d.count("/b")
	w.step(*now)
	assert.Equal(t, aBefore, d.count("/a"))
	assert.Greater(t, d.count("/b"), bBefore)
}

func TestWatch_Limits(t *testing.T) {
	w, _, now := testWatcher(t)
	mk := func(prefix string, n int) []string {
		var ps []string
		for i := 0; i < n; i++ {
			ps = append(ps, "/"+prefix+string(rune('a'+i/26/26%26))+string(rune('a'+i/26%26))+string(rune('a'+i%26)))
		}
		return ps
	}
	_, err := w.set("c1", mk("p", 200), *now)
	require.NoError(t, err)
	_, err = w.set("c1", mk("q", 201), *now)
	assert.ErrorIs(t, err, errTooMany)
	assert.Len(t, w.clients["c1"].paths, 200, "a rejected list leaves the old one")
	for _, c := range []string{"c2", "c3", "c4", "c5"} {
		_, err = w.set(c, mk(c, 200), *now)
		require.NoError(t, err)
	}
	_, err = w.set("c6", []string{"/one-too-many"}, *now)
	assert.ErrorIs(t, err, errFull)
	assert.Nil(t, w.clients["c6"])
	// Reusing a path someone already watches costs nothing.
	_, err = w.set("c6", mk("p", 1), *now)
	assert.NoError(t, err)
	// Replacing the list of a client at the limit is judged without its old list: 200 other paths still fit.
	_, err = w.set("c5", mk("z", 200), *now)
	assert.NoError(t, err)
	// A client whose lease ran out no longer counts, even before a period has dropped it.
	*now = now.Add(61 * time.Second)
	_, err = w.set("late", mk("late", 200), *now)
	assert.NoError(t, err)
}

func TestWatch_RevertThenNewStateNeedsTwoLooks(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	w.step(tick(now)) // confirmed A
	d.put("/a", 2)
	w.step(tick(now)) // sees B
	d.put("/a", 1)
	assert.Empty(t, w.step(tick(now))) // back to A: not pending
	*now = now.Add(10 * time.Second)
	d.put("/a", 3)
	assert.Empty(t, w.step(*now), "a first look at C is not sent, however long ago B was seen")
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, int64(3), *got[0].Size)
}

func TestWatch_ASlowLookDoesNotEatTheFiveSeconds(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	w.step(tick(now)) // confirmed at size 1
	d.put("/a", 2)
	looks := w.look(tick(now))
	*now = now.Add(6 * time.Second) // the stat hung
	assert.Empty(t, w.apply(looks, *now))
	d.put("/a", 3)
	assert.Empty(t, w.step(tick(now)), "seen once, half a second after the difference was first known")
	got := w.step(tick(now))
	require.Len(t, got, 1)
	assert.Equal(t, int64(3), *got[0].Size)
}

func TestWatch_ALookFromBeforeAPathWasDroppedIsNotItsFirstLook(t *testing.T) {
	w, d, now := testWatcher(t)
	d.put("/a", 1)
	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now)) // seen once: one more equal look would send
	looks := w.look(tick(now))
	w.set("c1", nil, *now)
	assert.Empty(t, w.apply(looks, *now), "nobody watches it any more")

	w.set("c1", []string{"/a"}, *now)
	w.step(tick(now))
	looks = w.look(tick(now))
	w.set("c1", nil, *now)
	w.set("c2", []string{"/a"}, *now) // watched again while the stat was out
	assert.Empty(t, w.apply(looks, *now), "that look was for the entry that is gone")
	assert.Empty(t, w.step(tick(now)), "the first look since it is watched again")
	require.Len(t, w.step(tick(now)), 1)
}
