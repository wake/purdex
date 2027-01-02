package conversation

import (
	"context"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/store"
)

// Measurement of conversation loads (spec docs/specs/2027-01-02-conversation-load-measure-spec.md): numbers only, and a
// read never waits for the database.

// loadStore keeps the conversation load measurements (meta.db).
type loadStore interface {
	AddRead(context.Context, store.ConversationRead) error
	AddOpen(context.Context, store.ConversationOpen) error
}

const (
	loadQueue        = 256
	loadDrain        = time.Second
	loadWriteTimeout = 500 * time.Millisecond
)

// loadWriter writes measurements on one goroutine from a bounded queue; a full or closed queue drops. It lives from the
// module's setup to the daemon's close, not with Start and Stop.
type loadWriter struct {
	store    loadStore
	bootedAt time.Time
	queue    chan func(context.Context) error
	done     chan struct{}
	// mu guards closed; send holds it for reading through its send, so close never closes the queue under a sender
	mu              sync.RWMutex
	closed          bool
	dropped, failed atomic.Int64
}

// WithLoadStore turns the load measurement on.
func (m *Module) WithLoadStore(s loadStore, bootedAt time.Time) *Module {
	w := &loadWriter{store: s, bootedAt: bootedAt, queue: make(chan func(context.Context) error, loadQueue), done: make(chan struct{})}
	go func() {
		defer close(w.done)
		for write := range w.queue {
			// its own context: the module's is cancelled before the queue is drained
			ctx, cancel := context.WithTimeout(context.Background(), loadWriteTimeout)
			if write(ctx) != nil {
				w.failed.Add(1)
			}
			cancel()
		}
	}()
	m.loads = w
	return m
}

// Close writes what is still queued; the daemon calls it once HTTP is shut down.
func (m *Module) Close() error {
	if m.loads != nil {
		m.loads.close()
	}
	return nil
}

func (w *loadWriter) send(write func(context.Context) error) {
	w.mu.RLock()
	defer w.mu.RUnlock()
	if !w.closed {
		select {
		case w.queue <- write:
			return
		default:
		}
	}
	w.dropped.Add(1)
}

func (w *loadWriter) close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	close(w.queue)
	w.mu.Unlock()
	select {
	case <-w.done:
	case <-time.After(loadDrain):
	}
	if d, f, left := w.dropped.Load(), w.failed.Load(), len(w.queue); d+f+int64(left) > 0 {
		log.Printf("[conversation] load measurements: %d dropped, %d failed, %d unwritten", d, f, left)
	}
}

// readTrace measures one read of a conversation. A nil trace (no store) does nothing; only Exclusive still runs fn.
type readTrace struct {
	w         *loadWriter
	began     time.Time
	row       store.ConversationRead
	entry     *convfeed.Entry
	stats     convfeed.ReadStats
	gate      time.Duration
	resolve   time.Duration
	waited    time.Duration // for the entry's lock, to take the window
	ok, saved bool
}

// traceRead starts the measurement of one read that began at began.
func (m *Module) traceRead(began time.Time, p provider, sid, kind string, entry *convfeed.Entry) *readTrace {
	if m.loads == nil {
		return nil
	}
	return &readTrace{w: m.loads, began: began, entry: entry,
		row: store.ConversationRead{At: began.UnixMilli(), Provider: p.name, SessionID: sid, Kind: kind, UptimeMs: millis(began.Sub(m.loads.bootedAt))}}
}

// exclusive is Entry.Exclusive, timing the wait for the gate.
func (t *readTrace) exclusive(ctx context.Context, entry *convfeed.Entry, fn func() error) error {
	if t == nil {
		return entry.Exclusive(ctx, fn)
	}
	asked, entered := time.Now(), false
	err := entry.Exclusive(ctx, func() error {
		entered, t.gate = true, time.Since(asked)
		return fn()
	})
	if !entered {
		t.gate = time.Since(asked)
	}
	return err
}

func (t *readTrace) view(waited time.Duration, turns int) {
	if t != nil {
		t.waited, t.row.Turns = t.waited+waited, int64(turns)
	}
}

// succeeded marks the answer ready; without it finish records an error or a cancel.
func (t *readTrace) succeeded() {
	if t != nil {
		t.ok = true
	}
}

// finish records the read once; ctx is the request's or the connection's.
func (t *readTrace) finish(ctx context.Context) {
	if t == nil || t.saved {
		return
	}
	t.saved = true
	r := t.row
	switch {
	case t.ok:
		r.Outcome = "ok"
	case ctx.Err() != nil:
		r.Outcome = "cancelled"
	default:
		r.Outcome = "error"
	}
	r.TotalMs = millis(time.Since(t.began))
	r.Cache = string(t.stats.Cache)
	r.GateMs, r.ResolveMs = millis(t.gate), millis(t.resolve)
	r.LockMs, r.SearchMs, r.ParseMs = millis(t.stats.Lock+t.waited), millis(t.stats.Search), millis(t.stats.Parse)
	if !t.stats.Done.IsZero() {
		r.CopyMs = millis(t.entry.CopySince(t.stats.Done))
	}
	r.Bytes, r.NewBytes = t.stats.Bytes, t.stats.NewBytes
	s := t.w.store
	t.w.send(func(ctx context.Context) error { return s.AddRead(ctx, r) })
}

func millis(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }
