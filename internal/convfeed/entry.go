package convfeed

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// fingerprintBytes is how much of the file before the last fed offset is
// remembered to notice a same-inode truncate-and-rewrite.
const fingerprintBytes = 64

// searchRetry is how long after a search for earlier files that stopped at its bound the next one may start. A search
// costs up to a second under the entry's lock, and a follower refreshes about that often.
const searchRetry = 30 * time.Second

// Source is the resolver's current answer for a conversation: the open file,
// an identity that changes when the path now resolves to another file
// (device:inode), and whether a confirmed live pane runs the session.
type Source struct {
	File     File
	Identity string
	Live     bool

	// Set by the Resolver (the Entry ignores them): the pane's light or "ended" / "unknown", "terminal" while a pane
	// runs the session, and what closes the open file once the caller is done with it.
	Status  string
	Backend string
	Closer  io.Closer
	// Path is the resolved transcript path (under the symlink-resolved projects root); the Resolver sets it.
	Path string
	// StatusAt is when Status / Backend were read (before the lookup began). The Entry refuses a reading older than the
	// one it already holds, so a follower that waited for the gate cannot move the header backwards; zero = untimed,
	// always applied.
	StatusAt time.Time
	// Earlier finds the files that hold the conversation before File, oldest first; the caller closes them. The Resolver
	// sets it; nil: there are none.
	Earlier func(ctx context.Context) ([]Segment, error)
	// Lifetime, when set, is what ends a read of several files once it began (the daemon stops); the request does not.
	Lifetime context.Context
	// FrameID is the confirmed owning frame of a live source (the Resolver sets it; the Entry ignores it).
	FrameID string
	// Stats, when set, is filled by Refresh; nil: nothing is timed.
	Stats *ReadStats
}

// RefreshResult says what a Refresh did to the model.
type RefreshResult struct {
	Changed bool // the revision moved (or a new epoch started)
	Reset   bool // a new epoch started: the file was replaced, shrank, was rewritten, or had a gap
}

// ErrBadCursor is returned by ParseCursor for anything that is not "<epoch>:<revision>".
var ErrBadCursor = errors.New("convfeed: bad cursor")

// Normalizer builds one conversation from a transcript fed line by line; offsets, gaps and changes are as
// documented on ccnorm.Normalizer. Header's queued messages are those waiting to be read.
type Normalizer interface {
	Feed(offset int64, line []byte) ([]convmodel.Change, error)
	Skip(offset, length int64) error
	Next() int64
	Segment(more bool)
	SetLive(live bool) []convmodel.Change
	MarkInterrupted(atMs int64) []convmodel.Change
	Header() (title string, usage *convmodel.Usage, queued []convmodel.Queued)
	HiddenQueued() int
	// QueuedNotices is how many of those are task notifications, which Up leaves queued.
	QueuedNotices() int
	QueueCut() bool
	// Settings is nil when there are none. Like Header's usage, a value handed out is never modified afterwards,
	// pointees included: the Entry compares with it and encoders read it without a lock. Nothing to say is nil,
	// never an empty Settings, Context or RateLimits.
	Settings() *convmodel.Settings
	Conversation() convmodel.Conversation
}

var _ Normalizer = (*ccnorm.Normalizer)(nil)

// newClaudeNormalizer is the factory used when none is given.
func newClaudeNormalizer(sessionID string) Normalizer {
	return ccnorm.New(ccnorm.Options{SessionID: sessionID})
}

// Entry is one conversation: a normalizer instance fed from its transcript,
// with a revision per turn and item. mu is held for a refresh and for every
// read of the model; the caller (the cache) never holds a lock of its own
// while it runs.
type Entry struct {
	mu        sync.Mutex
	sessionID string
	// gate serializes whole resolve-and-refresh runs (Exclusive); unlike mu it can be waited on with a context.
	gate chan struct{}

	epoch    string
	newNorm  func(sessionID string) Normalizer // makes norm, once per epoch
	norm     Normalizer
	identity string
	rev      uint64
	changed  map[changeKey]uint64 // changeKey → the revision that last changed it
	headRev  uint64               // the revision that last changed the header
	title    string
	usage    *convmodel.Usage
	settings *convmodel.Settings
	queued   []convmodel.Queued // messages waiting in Claude Code's queue (user and peer)
	hidden   int                // queued harness entries the header does not show (recall refuses unless all are notices)
	notices  int                // the task notifications among them
	cut      bool               // the queue may be missing rows (Normalizer.QueueCut)
	bg       Background         // the background work Claude Code's last Stop listed (not in the transcript: set by SetBackground)
	live     bool
	// status and backend are the resolver's answer as of the last Refresh (the pane's light or ended / unknown, and
	// "terminal" while a pane runs the session). They live in the entry so that a header, a window and a cursor read
	// together never mix two requests' views; a change bumps the revision like a title change does.
	status   string
	backend  string
	statusAt time.Time // the reading status / backend came from

	// Offsets are the normalizer's: they run on over the earlier files (Source.Earlier) and then the current one, whose
	// first byte is at segBase (0 when it is the only file).
	segBase int64
	joined  bool // the search for earlier files has been done for this epoch
	// searchAt is when to search again after a search that stopped at its bound.
	searchAt time.Time
	fp       []byte // the bytes before the last fed offset
	fpEnd    int64  // the offset fp ends at

	snap    convmodel.Conversation
	snapRev uint64
	snapOK  bool
	copied  atomic.Pointer[copyMark] // the last deep copy (conv)

	born     atomic.Uint32 // why the entry started empty (cacheResults); the cache reads it without mu
	everRead atomic.Bool   // a Refresh has completed
	filled   bool          // the content is that of a completed read

	// feedHook, when set (tests only), stands in for the normalizer's Feed, to make it report a gap.
	feedHook func(off int64, line []byte) ([]convmodel.Change, error)
}

// NewEntry returns an empty entry for the session; the first Refresh reads
// the file from zero. It reads a Claude Code transcript.
func NewEntry(sessionID string) *Entry { return newEntry(sessionID, newClaudeNormalizer) }

func newEntry(sessionID string, newNorm func(string) Normalizer) *Entry {
	e := &Entry{sessionID: sessionID, newNorm: newNorm, gate: make(chan struct{}, 1)}
	e.newEpoch()
	return e
}

// Exclusive runs fn with the entry's refresh gate held: one resolve-and-refresh at a time per conversation. Waiting
// for the gate ends with the context, so a request that is queued behind a long first read holds nothing (no open
// file) and goes away when its caller does.
func (e *Entry) Exclusive(ctx context.Context, fn func() error) error {
	select {
	case e.gate <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-e.gate }()
	return fn()
}

func newEpochID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("convfeed: crypto/rand: " + err.Error()) // not reachable on a working system
	}
	return hex.EncodeToString(b[:])
}

// newEpoch starts over: a fresh normalizer and epoch, revision 0.
func (e *Entry) newEpoch() {
	e.epoch = newEpochID()
	e.norm = e.newNorm(e.sessionID)
	e.rev = 0
	e.headRev = 0
	e.changed = map[changeKey]uint64{}
	e.title, e.usage, e.settings, e.queued, e.bg = "", nil, nil, nil, Background{}
	e.hidden, e.cut = 0, false
	e.status, e.backend, e.statusAt = "", "", time.Time{}
	e.segBase, e.fp, e.fpEnd = 0, nil, 0
	e.snapOK = false
}

// changeKey is two fields, not a joined string: an id may hold any byte. item "" is the turn's own header.
type changeKey struct{ turn, item string }

// bump records a non-empty change list under a new revision.
func (e *Entry) bump(changes []convmodel.Change) {
	if len(changes) == 0 {
		return
	}
	e.rev++
	for _, c := range changes {
		e.changed[changeKey{c.TurnID, c.ItemID}] = e.rev
	}
	e.snapOK = false
}

// Refresh brings the model up to what src's file holds now, then applies the
// liveness. A new epoch starts (and the file is read from zero) when the
// identity differs from the entry's, the file shrank below the last fed
// offset, the bytes before that offset are no longer what was read (a
// same-inode rewrite), or the normalizer reported a gap.
//
// A conversation that Claude Code split over several files is read whole, the earlier files first, and then follows the
// current one. That read does not end with ctx: the entry holds either everything or nothing, so nobody sees half a
// history. Until the current file has its first timestamp the earlier ones cannot be told, and it is read alone. So it is
// when the search stops at its bound: it is tried again after searchRetry, and what it then finds starts a new epoch.
func (e *Entry) Refresh(ctx context.Context, src Source) (res RefreshResult, err error) {
	st := src.Stats
	var asked time.Time
	if st != nil {
		asked = time.Now()
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	var search time.Duration
	var from int64
	if st != nil {
		locked := time.Now()
		st.Lock += locked.Sub(asked)
		wasFilled, born := e.filled, e.bornResult()
		from = e.norm.Next()
		defer func() {
			if res.Reset {
				from = 0
			}
			st.Search += search
			st.Bytes = e.norm.Next()
			st.NewBytes += max(0, st.Bytes-from)
			// a retry of the same request must not turn the miss that the first attempt made into a hit
			if st.Cache == "" || st.Cache == CacheHit {
				switch {
				case !wasFilled:
					st.Cache = born
				case res.Reset:
					st.Cache = CacheReset
				default:
					st.Cache = CacheHit
				}
			}
			st.Done = time.Now()
			st.Parse += st.Done.Sub(locked) - search
		}()
	}
	size, err := src.File.Size()
	if err != nil {
		return res, err
	}
	restart := e.restart(src, size)
	joined := e.joined && !restart
	var earlier []Segment
	if !joined && src.Earlier != nil && (restart || !time.Now().Before(e.searchAt)) && firstStamp(src.File) != 0 {
		began := time.Now()
		earlier, err = src.Earlier(ctx)
		search = time.Since(began)
		if err != nil && !errors.Is(err, ErrLookupBound) {
			return res, err // the entry is as it was
		}
		defer closeSegments(earlier)
		joined, e.searchAt = err == nil, time.Time{}
		if !joined {
			e.searchAt = time.Now().Add(searchRetry)
		}
	}
	if restart || len(earlier) > 0 && e.identity != "" { // an empty conversation may have been shown already
		e.newEpoch()
		res.Reset = true
	}
	e.identity, e.joined = src.Identity, joined

	startRev := e.rev
	for attempt := 0; ; attempt++ {
		if len(earlier) > 0 {
			err = e.readAll(ctx, src, earlier, size)
		} else {
			err = e.feedFrom(ctx, src.File, size)
		}
		if !errors.Is(err, convmodel.ErrGap) {
			break
		}
		if attempt > 0 || len(earlier) == 0 && e.segBase > 0 { // the earlier files are not open here: the next Refresh reads all
			break
		}
		e.newEpoch() // a gap: nothing can be trusted past it; read again from zero
		res.Reset = true
		e.identity = src.Identity
		startRev = 0
	}
	if err != nil {
		emptied := len(earlier) > 0 || errors.Is(err, convmodel.ErrGap)
		if emptied { // nothing of a read that did not finish
			e.newEpoch()
			e.identity, e.joined = "", false
		}
		if e.filled && (emptied || res.Reset) { // what was read is gone: the next read is a reset
			e.setBorn(CacheReset)
			e.filled = false
		}
		return res, err
	}
	e.filled = true
	e.everRead.Store(true)
	// live, status and backend are one reading of the owner: a reading older than the one held changes none of them
	if stale := !src.StatusAt.IsZero() && src.StatusAt.Before(e.statusAt); !stale {
		e.bump(e.norm.SetLive(src.Live))
		e.live = src.Live
		if src.Status != e.status || src.Backend != e.backend {
			e.status, e.backend = src.Status, src.Backend
			e.rev++
			e.headRev = e.rev
		}
		if !src.StatusAt.IsZero() {
			e.statusAt = src.StatusAt // every accepted reading moves the watermark, also one that changed nothing
		}
	}
	e.refreshHeader()
	res.Changed = res.Reset || e.rev != startRev
	return res, nil
}

// restart reports whether the entry's state no longer describes src's file.
func (e *Entry) restart(src Source, size int64) bool {
	fed := e.norm.Next() - e.segBase
	if fed == 0 && e.identity == "" {
		return false // nothing read yet
	}
	switch {
	case e.identity != "" && src.Identity != e.identity:
		return true
	case size < fed:
		return true
	case e.fpEnd > 0 && !e.fingerprintHolds(src.File):
		return true
	}
	return false
}

func (e *Entry) fingerprintHolds(f File) bool {
	buf := make([]byte, len(e.fp))
	n, _ := f.ReadAt(buf, e.fpEnd-e.segBase-int64(len(e.fp))) // io.EOF with a full read is a full read
	return n == len(buf) && bytes.Equal(buf, e.fp)
}

// readAll reads the earlier files and then src's from their starts, into a new epoch.
func (e *Entry) readAll(ctx context.Context, src Source, earlier []Segment, size int64) error {
	if ctx = context.WithoutCancel(ctx); src.Lifetime != nil {
		ctx = src.Lifetime
	}
	for _, s := range earlier {
		n, err := s.File.Size()
		if err != nil {
			return err
		}
		e.segment(true)
		if err := e.feedFrom(ctx, s.File, n); err != nil {
			return err
		}
	}
	e.segment(false)
	return e.feedFrom(ctx, src.File, size)
}

// segment starts the next file where the last complete line of the one before ended.
func (e *Entry) segment(more bool) {
	e.norm.Segment(more)
	e.segBase, e.fp, e.fpEnd = e.norm.Next(), nil, 0
}

// feedFrom reads the lines from the normalizer's next offset to size, a size of the file that starts at segBase.
func (e *Entry) feedFrom(ctx context.Context, f File, size int64) error {
	_, err := readLines(ctx, f, e.norm.Next()-e.segBase, size, lineSink{
		feed: func(off int64, line []byte) error {
			off += e.segBase
			feed := e.norm.Feed
			if e.feedHook != nil {
				feed = e.feedHook
			}
			changes, err := feed(off, line)
			if err != nil {
				return err
			}
			e.bump(changes)
			e.rollFingerprint(off, line)
			return nil
		},
		skip: func(off, length int64) error {
			if err := e.norm.Skip(e.segBase+off, length); err != nil {
				return err
			}
			// not read: the fingerprint stays where the last line read ends, still a valid check of the bytes before it
			return nil
		},
	})
	return err
}

// rollFingerprint keeps the last fingerprintBytes of what was actually fed, line by line, so the fingerprint is
// right at every point: a read cut short by cancellation or an error still leaves one for the offset reached,
// built from the bytes the model was built from, not from whatever the file holds by then.
func (e *Entry) rollFingerprint(off int64, line []byte) {
	// only the line's tail can reach the fingerprint; copying all of it would keep the whole line in memory with the entry
	line = line[max(0, len(line)-fingerprintBytes):]
	end := e.norm.Next()
	if e.fpEnd != off {
		e.fp = nil // a skipped (oversize) line sits between: the bytes must be contiguous, so start again from this line
	}
	buf := make([]byte, 0, len(e.fp)+len(line)+1)
	buf = append(buf, e.fp...)
	buf = append(buf, line...)
	buf = append(buf, '\n')
	if len(buf) > fingerprintBytes {
		buf = buf[len(buf)-fingerprintBytes:]
	}
	e.fp, e.fpEnd = buf, end
}

// refreshHeader bumps the revision when the title, the usage, the settings, the queued messages or the queue cut changed.
func (e *Entry) refreshHeader() {
	title, usage, queued := e.norm.Header()
	settings := e.norm.Settings()
	e.hidden, e.notices = e.norm.HiddenQueued(), e.norm.QueuedNotices() // not on the wire, so not part of the revision
	cut := e.norm.QueueCut()
	// DeepEqual: both carry pointers, fresh ones on every call
	if title == e.title && reflect.DeepEqual(usage, e.usage) && reflect.DeepEqual(settings, e.settings) && sameQueued(queued, e.queued) && cut == e.cut {
		return
	}
	e.title, e.usage, e.settings, e.queued, e.cut = title, usage, settings, queued, cut
	e.rev++
	e.headRev = e.rev
	e.snapOK = false
}

func sameQueued(a, b []convmodel.Queued) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// conv is the model's copy for the current revision (cached until it moves).
// The caller holds mu.
func (e *Entry) conv() *convmodel.Conversation {
	if !e.snapOK || e.snapRev != e.rev {
		began := time.Now()
		e.snap = e.norm.Conversation()
		done := time.Now()
		e.copied.Store(&copyMark{done, done.Sub(began)})
		e.snapRev = e.rev
		e.snapOK = true
	}
	return &e.snap
}

// Background is the background work a Claude Code session still has running, by kind (the Stop hook's background_tasks).
type Background struct {
	Shell    int
	Subagent int
	Other    int // monitor, workflow, cron
}

// Zero reports whether nothing runs in the background.
func (b Background) Zero() bool { return b == Background{} }

// SetBackground records the background work the agent module reports for the session. It does not come from the transcript, so the caller
// asks after every refresh (see applyAbort for the shape); a change moves the header's revision like a title change does and reports true.
func (e *Entry) SetBackground(b Background) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.bg == b {
		return false
	}
	e.bg = b
	e.rev++
	e.headRev = e.rev
	e.snapOK = false
	return true
}

// Header is the title, usage and settings as of the current revision. Usage and Settings are read-only: what they point
// to is shared with the entry.
type Header struct {
	Title    string
	Usage    *convmodel.Usage
	Settings *convmodel.Settings
	Queued   []convmodel.Queued // messages waiting in Claude Code's queue, oldest first
	// HiddenQueued counts queued harness (system) entries that Queued leaves out; not on the wire.
	HiddenQueued int
	// QueuedNotices counts the task notifications among them; not on the wire.
	QueuedNotices int
	// QueueCut: the tracker is at its cap, or since the queue was last known empty it dropped a row or could not read a
	// line, so a row's absence proves nothing.
	QueueCut   bool
	Background Background // background work still running (shell commands, subagents, other); zero when none or unknown
	Live       bool
	Status     string // the pane's light, "ended" without a pane, "unknown" when the owner lookup failed
	Backend    string // "terminal" while a pane runs the session
}

// Header returns the conversation-level fields.
func (e *Entry) Header() Header {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.headerLocked()
}

func (e *Entry) headerLocked() Header {
	var u *convmodel.Usage
	if e.usage != nil {
		c := *e.usage
		u = &c
	}
	return Header{Title: e.title, Usage: u, Settings: e.settings, Queued: append([]convmodel.Queued(nil), e.queued...), HiddenQueued: e.hidden, QueuedNotices: e.notices, QueueCut: e.cut, Background: e.bg, Live: e.live, Status: e.status, Backend: e.backend}
}

// Epoch is the random id of the current normalizer instance.
func (e *Entry) Epoch() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.epoch
}

// Identity is the Source.Identity of the file the model was last read from; "" before a read and after a failed one.
func (e *Entry) Identity() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.identity
}

// Revision is the current revision within the epoch.
func (e *Entry) Revision() uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.rev
}

// HeaderChangedSince reports whether the title, usage, settings or queue changed after rev.
func (e *Entry) HeaderChangedSince(rev uint64) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.headRev > rev
}

// Cursor is "<epoch>:<revision>", opaque to clients.
func (e *Entry) Cursor() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.cursorLocked()
}

func (e *Entry) cursorLocked() string {
	return e.epoch + ":" + strconv.FormatUint(e.rev, 10)
}

// ParseCursor splits a cursor. A foreign epoch is not an error here: the
// caller compares it with Epoch and answers a reset.
func ParseCursor(s string) (epoch string, rev uint64, err error) {
	i := strings.LastIndexByte(s, ':')
	if i <= 0 || i == len(s)-1 {
		return "", 0, fmt.Errorf("%w: %q", ErrBadCursor, s)
	}
	epoch = s[:i]
	for _, c := range epoch {
		if c < '0' || c > '9' && c < 'a' || c > 'z' {
			return "", 0, fmt.Errorf("%w: %q", ErrBadCursor, s)
		}
	}
	rev, err = strconv.ParseUint(s[i+1:], 10, 64)
	if err != nil {
		return "", 0, fmt.Errorf("%w: %q", ErrBadCursor, s)
	}
	return epoch, rev, nil
}

// TurnChange is one turn that changed after a revision: its header (Items
// empty), whether the header itself changed, and the items that changed, in
// turn order.
type TurnChange struct {
	Turn          convmodel.Turn
	HeaderChanged bool
	Items         []convmodel.Item
	// Indexes[i] is Items[i]'s 0-based position in the turn's full item list (the normalizer only appends items, so a
	// position is stable within an epoch).
	Indexes []int
}

// ChangesSince lists the turns whose header or any item changed after rev,
// oldest first, each with only its changed items (their full current state).
func (e *Entry) ChangesSince(rev uint64) []TurnChange {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.changesSinceLocked(rev)
}

// Increment is what happened after a cursor, with the header and the new cursor of the same instant. Stale: the cursor
// is not this entry's (another epoch — a restart, an eviction, a rewritten file — or a revision from the future), so
// there are no changes to give and the caller sends a fresh snapshot.
type Increment struct {
	Stale   bool
	Changes []TurnChange
	Header  Header
	Cursor  string
}

// Increment returns the changes after the cursor (epoch, rev) under one hold of the lock.
func (e *Entry) Increment(epoch string, rev uint64) Increment {
	e.mu.Lock()
	defer e.mu.Unlock()
	inc := Increment{Header: e.headerLocked(), Cursor: e.cursorLocked()}
	if epoch != e.epoch || rev > e.rev {
		inc.Stale = true
		return inc
	}
	if rev == e.rev { // no record is newer than e.rev; a waiting follower asks on every poll
		return inc
	}
	inc.Changes = e.changesSinceLocked(rev)
	return inc
}

func (e *Entry) changesSinceLocked(rev uint64) []TurnChange {
	c := e.conv()
	var out []TurnChange
	for _, t := range c.Turns {
		var ch TurnChange
		ch.HeaderChanged = e.changed[changeKey{turn: t.ID}] > rev
		for pos, it := range t.Items {
			if e.changed[changeKey{t.ID, ccnorm.ItemID(it)}] > rev {
				ch.Items = append(ch.Items, it)
				ch.Indexes = append(ch.Indexes, pos)
			}
		}
		if !ch.HeaderChanged && len(ch.Items) == 0 {
			continue
		}
		ch.Turn = t
		ch.Turn.Items = nil
		out = append(out, ch)
	}
	return out
}

// InterruptRunning ends the conversation's last turn as interrupted when it is still running and began no later than
// at (see ccnorm.Normalizer.MarkInterrupted), for an interrupt the transcript does not record. The caller holds the
// entry's gate (Exclusive) or has just refreshed it, so the file has been read up to what is there.
func (e *Entry) InterruptRunning(at time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	changes := e.norm.MarkInterrupted(at.UnixMilli())
	if len(changes) == 0 {
		return false
	}
	e.bump(changes)
	e.refreshHeader()
	return true
}
