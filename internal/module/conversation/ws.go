package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/team"
)

// Defaults of the live stream (spec §8.2); the Module fields of the same names let tests shorten them.
const (
	defaultPollEvery      = 500 * time.Millisecond
	defaultFullEvery      = 2 * time.Second // a stream whose file and light did not change gets a full pass at least this often
	defaultReresolveEvery = 10 * time.Second
	defaultLookupRetry    = time.Second // the first wait after a lookup that gave no reliable answer (lookupWait)
	sendQueue             = 64
	pingEvery             = 25 * time.Second
	pongWait              = 60 * time.Second
	writeWait             = 10 * time.Second
	// frameOverhead is what {"type":…,"seq":…,"value":…} adds around a body (the longest type name and a 20-digit seq
	// fit in it): a changes frame is cut over to reset + snapshot by its whole size, not the body's.
	frameOverhead = 128
)

type frame struct {
	Type  string `json:"type"`
	Seq   uint64 `json:"seq"`
	Value any    `json:"value"`
}

type approvalOpJSON struct {
	Op       string        `json:"op"`
	Approval team.Approval `json:"approval"`
}

type heldOp struct {
	op string
	a  team.Approval
}

// outFrame is one queued frame: its type and an immutable value (or already-encoded JSON). The writer numbers and
// encodes it, so nothing expensive runs on the goroutine that queues (which may hold the team module's event lock).
type outFrame struct {
	typ   string
	value any
}

// wsConn is one live connection. Everything that reaches the client goes through enqueue onto the bounded send queue;
// the single writer numbers frames as it writes them, so seq is contiguous in queue order across frame types.
type wsConn struct {
	m      *Module
	p      provider
	conn   *websocket.Conn
	entry  *convfeed.Entry
	sid    string
	hostID string
	turns  int

	ctx    context.Context
	cancel context.CancelFunc
	out    chan outFrame

	mu       sync.Mutex // guards closed, ready, held, cleanups, done
	closed   bool       // no more frames are accepted
	ready    bool       // the approvals snapshot is queued: later ops go straight to the queue
	held     []heldOp
	cleanups []func()
	done     bool // shutdown has run its cleanups

	closeOnce sync.Once

	// the follower's position (only the follower goroutine touches these)
	epoch   string
	sentRev uint64
	// what the last capabilities frame (or the snapshot) said about sending: a change is pushed (U3-2)
	caps capsKey
	// the stage ledger's seq this connection has been told about (the snapshot or a resume's whole ledger sets it; a frame moves it)
	stagesSeq uint64
	// the measurement of the first frames; nil afterwards (only the handler's goroutine touches it)
	first *readTrace
}

// capsKey is the part of the capability table that moves while a conversation is open: whether a mod can take a prompt.
type capsKey struct{ send, interrupt, answer, sendNow string }

func capsKeyOf(c *convmodel.Capabilities) capsKey {
	return capsKey{c.Send, c.Interrupt, c.AnswerQuestion, c.SendNow}
}

// pushCaps queues a conversation.capabilities frame when the table changed since the snapshot or the last frame (a mod
// that announced prompt.v1 came or went), so the App enables or disables its input at once instead of on the next fetch.
func (c *wsConn) pushCaps() bool {
	return c.pushCapsFor(c.entry.Header())
}

// pushCapsFor does the same from a header the caller already holds: the frames after a refresh are built from one header,
// and the capabilities that depend on it (live) must leave from that same reading, ahead of it.
func (c *wsConn) pushCapsFor(h convfeed.Header) bool {
	caps := c.p.capabilities(c.sid, h.Backend, headerLive(h))
	if k := capsKeyOf(caps); k != c.caps {
		c.caps = k
		return c.enqueue("conversation.capabilities", map[string]any{"capabilities": caps})
	}
	return true
}

// pushStages queues a conversation.stages frame with every stage that changed since this connection last heard: one frame per
// tick at most, and none while nothing changed. Like a slow reader's changes, it waits while the send queue is half full.
func (c *wsConn) pushStages() bool {
	if len(c.out) >= cap(c.out)/2 {
		return true
	}
	list, seq := c.m.ledger(c.p).since(c.sid, c.stagesSeq, c.m.tuning().now())
	if len(list) == 0 {
		c.stagesSeq = seq
		return true
	}
	if !c.enqueue("conversation.stages", map[string]any{"stages": list}) {
		return false
	}
	c.stagesSeq = seq
	return true
}

// sendAllStages follows a cursor resume with the whole ledger ("full"): the App cannot otherwise know which ids were
// deleted while it was away, so it replaces its set with this one. An empty ledger is said too.
func (c *wsConn) sendAllStages() bool {
	if !c.m.keepsStages(c.p) {
		return true
	}
	l := c.m.ledger(c.p)
	seq := l.seqOf(c.sid) // read before the stages: a change in between is sent again, never lost
	list, _ := l.snapshot(c.sid, c.m.tuning().now())
	if !c.enqueue("conversation.stages", map[string]any{"full": true, "stages": list}) {
		return false
	}
	c.stagesSeq = seq
	return true
}

// enqueue numbers and queues one frame. It never blocks: a full queue is a real overflow and ends the connection.
func (c *wsConn) enqueue(typ string, value any) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.enqueueLocked(typ, value)
}

func (c *wsConn) enqueueLocked(typ string, value any) bool {
	if c.closed {
		return false
	}
	select {
	case c.out <- outFrame{typ, value}:
		return true
	default:
		c.overflowLocked()
		return false
	}
}

// overflowLocked ends the connection from a context that may hold the team module's event lock: shutdown takes that
// lock (cancelling the subscription), so it runs on its own goroutine.
func (c *wsConn) overflowLocked() {
	c.closed = true
	go c.shutdown()
}

// onApproval is the SubscribeSession callback. It runs under the team module's event lock: it only enqueues.
func (c *wsConn) onApproval(op string, a team.Approval) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if !c.ready { // the approvals snapshot is not queued yet: keep the op behind it, in order
		if len(c.held) >= sendQueue {
			c.overflowLocked()
			return
		}
		c.held = append(c.held, heldOp{op, a})
		return
	}
	c.enqueueLocked("approval", approvalOpJSON{Op: op, Approval: a})
}

// sendApprovals queues the approvals snapshot, then the ops that arrived meanwhile, and opens the direct path.
func (c *wsConn) sendApprovals(open []team.Approval) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if open == nil {
		open = []team.Approval{}
	}
	if !c.enqueueLocked("approvals.snapshot", map[string]any{"approvals": open}) {
		return
	}
	for _, h := range c.held {
		if !c.enqueueLocked("approval", approvalOpJSON{Op: h.op, Approval: h.a}) {
			return
		}
	}
	c.held, c.ready = nil, true
}

// addCleanup registers something to undo when the connection ends; if it already ended, it runs now.
func (c *wsConn) addCleanup(f func()) {
	c.mu.Lock()
	if c.done {
		c.mu.Unlock()
		f()
		return
	}
	c.cleanups = append(c.cleanups, f)
	c.mu.Unlock()
}

// shutdown is the one close path: normal close, read or write error, context cancel, overflow, module Stop. It
// releases the approvals subscription and the responder hold exactly once (both are idempotent besides).
func (c *wsConn) shutdown() {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		c.cancel()
		_ = c.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		c.conn.Close()
		c.mu.Lock()
		fs := c.cleanups
		c.cleanups, c.done = nil, true
		c.mu.Unlock()
		for i := len(fs) - 1; i >= 0; i-- {
			fs[i]()
		}
	})
}

// handleWS answers GET /ws/conversations/{provider}/{session_id}?after=<cursor>&turns=N. Everything that can fail with
// a plain status (validation, the cache pin, a transcript that is not there) happens before the upgrade.
func (m *Module) handleWS(w http.ResponseWriter, r *http.Request) {
	began := time.Now()
	p, ok := m.provider(r.PathValue("provider"))
	if !ok {
		writeError(w, http.StatusNotFound, "provider_unsupported")
		return
	}
	sid := r.PathValue("session_id")
	if !sessionIDRe.MatchString(sid) {
		writeError(w, http.StatusBadRequest, "bad_session_id")
		return
	}
	q := r.URL.Query()
	if q.Has("before") || q.Has("around") {
		writeError(w, http.StatusBadRequest, "bad_query")
		return
	}
	var afterEpoch string
	var afterRev uint64
	hasAfter := q.Has("after")
	if hasAfter {
		var err error
		if afterEpoch, afterRev, err = convfeed.ParseCursor(q.Get("after")); err != nil {
			writeError(w, http.StatusBadRequest, "bad_cursor")
			return
		}
	}
	turns, ok := intParam(w, r, "turns", "bad_turns", defaultTurns, 1, maxTurns)
	if !ok {
		return
	}

	entry, release, err := p.cache.Acquire(r.Context(), sid)
	if err != nil {
		if errors.Is(err, convfeed.ErrBusy) {
			writeError(w, http.StatusServiceUnavailable, "busy")
		}
		return
	}
	defer release() // every path below, the upgrade failing included

	trace := m.traceRead(began, p, sid, "stream", entry)
	defer trace.finish(r.Context()) // the returns before the connection is set up; after it, its own context is used below

	if err := trace.exclusive(r.Context(), entry, func() error { return m.refreshTraced(r.Context(), p, entry, sid, trace) }); err != nil {
		m.writeRefreshError(w, r, err)
		return
	}

	// A connection is admitted only while the module runs: Stop and this check share m.mu, so no connection can start
	// (or be counted) after Stop began waiting for them.
	runCtx, wg, ok := m.admitWS()
	if !ok {
		writeError(w, http.StatusServiceUnavailable, "stopping")
		return
	}
	defer wg.Done()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade has answered
	}
	ctx, cancel := context.WithCancel(runCtx)
	c := &wsConn{m: m, p: p, conn: conn, entry: entry, sid: sid, hostID: m.hostID(), turns: turns,
		ctx: ctx, cancel: cancel, out: make(chan outFrame, m.queueCap())}
	defer c.shutdown()

	go c.writeLoop()
	go c.readLoop()

	// a conversation stream is a remote responder for terminal-only approvals while it is open
	open, err := m.joinApprovals(p, c)
	if err != nil { // no empty snapshot: the client reconnects
		log.Printf("[conversation] approvals subscription: %v", err)
		trace.finish(ctx)
		return
	}

	// c.caps stays empty until a snapshot goes out: a resume from a cursor carries no table and what changed while the client was
	// away is unknown, so the first tick pushes the current one
	c.first = trace
	sent := c.sendFirst(hasAfter, afterEpoch, afterRev)
	c.first = nil
	if sent {
		trace.succeeded()
	}
	trace.finish(ctx)
	if !sent {
		return
	}
	c.sendApprovals(open)
	c.follow()
}

// sendFirst queues the first conversation frames: the catch-up from a valid cursor and the whole ledger, else a snapshot.
func (c *wsConn) sendFirst(hasAfter bool, afterEpoch string, afterRev uint64) bool {
	if hasAfter {
		inc := c.entry.Increment(afterEpoch, afterRev)
		if !inc.Stale {
			if body, ok := c.m.encodeIncrement(c.m.echoEntry(c.p, c.entry), inc, c.sid, c.hostID, frameOverhead); ok {
				c.setPosition(inc.Cursor)
				return c.enqueue("conversation.changes", json.RawMessage(body)) && c.sendAllStages()
			}
		}
	}
	return c.sendSnapshot()
}

// sendSnapshot queues a snapshot frame (with the connection's `turns`) and moves the follower's position to its cursor.
func (c *wsConn) sendSnapshot() bool {
	caps := capsOf(c) // the table the snapshot says is also the baseline a later change is compared with
	c.caps = capsKeyOf(caps)
	seq := c.m.ledger(c.p).seqOf(c.sid) // read before the snapshot reads the stages: a change in between is sent again, never lost
	body, cursor, _, code := c.m.snapshotBody(c.p, c.entry, c.sid, c.hostID, caps, c.turns, -1, "", false, false, c.first)
	if code != "" {
		log.Printf("[conversation] snapshot frame: %s", code)
		return false
	}
	c.setPosition(cursor)
	c.stagesSeq = seq
	return c.enqueue("conversation.snapshot", json.RawMessage(body))
}

func (c *wsConn) setPosition(cursor string) {
	if epoch, rev, err := convfeed.ParseCursor(cursor); err == nil {
		c.epoch, c.sentRev = epoch, rev
	}
}

// follow re-reads the transcript every poll interval and pushes what changed, until the connection ends.
func (c *wsConn) follow() {
	tick := time.NewTicker(c.m.pollEvery())
	defer tick.Stop()
	var (
		src        convfeed.Source
		have       bool
		resolvedAt time.Time
		retryWait  time.Duration // the wait after the last lookup with no reliable answer; 0 after one that had it
		retryAt    time.Time     // with no source held: not looked up before this
		// what the last full pass saw, for the quiet-stream gate (quiet)
		passAt   time.Time
		passSize int64
		passGen  uint64
	)
	dropSrc := func() {
		if have {
			src.Closer.Close()
			have = false
		}
	}
	defer dropSrc()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-tick.C:
		}
		if !c.pushCaps() || !c.pushStages() { // before the quiet gate: a stage change is no transcript change
			return
		}
		if !have && time.Now().Before(retryAt) {
			// others may have read into the shared entry; no identity: a failed read emptied it, and nothing is not to be sent
			if c.entry.Identity() != "" && !c.push() {
				return
			}
			continue
		}
		// A stream whose transcript did not grow, whose light, abort and background list cannot have changed (the agent module
		// took in nothing) and that had a full pass a moment ago has nothing to find: the poll is a stat and a comparison, not
		// an entry lock and a store query (G3c). The full pass still runs at least every fullEvery, and always for a source the
		// gate cannot judge.
		if have && time.Since(resolvedAt) < c.m.reresolveEvery() && c.m.quiet(c.p.light, src, passAt, passSize, passGen) {
			continue
		}
		// what this pass will have seen: taken BEFORE it, so an event or a write that lands during the pass makes the next one
		// run (the gate compares against these)
		preAt, preSize, preGen := time.Now(), c.m.fileSize(src), lightGeneration(c.p.light)
		// The cheap light is read before the entry gate (a store query must not hold up other followers of the entry)
		// for the frame the last full lookup confirmed, and applied only to that same source.
		lightAt := time.Now() // before the query: the Entry compares readings by this
		light, lightOK, lightFrame := cheapLight(c.p.light, src, have, c.sid)
		execLight, execAt, execState := c.m.workerLight(c.ctx, c.p, src, have, c.sid)
		looked, status := false, ""
		err := c.entry.Exclusive(c.ctx, func() error {
			// a worker that is gone ends the source at once: the full lookup says what runs the session now
			// the entry is shared: once another reader took it to another file, feeding ours would start it over (#4420)
			if !have || c.entry.Identity() != src.Identity || execState == execLightGone || time.Since(resolvedAt) >= c.m.reresolveEvery() {
				dropSrc()
				looked = true
				s, err := c.p.resolve(c.ctx, c.sid)
				if err != nil {
					return err
				}
				src, have, resolvedAt, status = s, true, time.Now(), s.Status
			} else if lightOK && src.Live && src.FrameID == lightFrame {
				src.Status, src.StatusAt = light, lightAt
			} else if execState == execLightFound && src.Live && src.Backend == "execution" {
				src.Status, src.StatusAt = execLight, execAt
			}
			if _, err := c.entry.Refresh(c.ctx, src); err != nil {
				return err
			}
			c.m.applyModState(c.p, c.entry, c.sid)
			c.m.observe(c.p, c.sid, c.entry)
			return nil
		})
		if c.ctx.Err() != nil {
			return
		}
		// only a pass that looked the file up moves the wait: a held file that failed is looked up again on the next tick
		if looked {
			retryWait = lookupWait(retryWait, status, err, c.m.reresolveEvery())
			if err != nil {
				retryAt = time.Now().Add(retryWait)
			} else if retryWait > 0 { // found without asking the owner, so it may be an older file: look again soon (#4420)
				resolvedAt = resolvedAt.Add(retryWait - c.m.reresolveEvery())
			}
		}
		if err != nil {
			dropSrc() // a vanished or shrunk file
			continue
		}
		passAt, passSize, passGen = preAt, preSize, preGen
		if !c.push() || !c.pushStages() { // the pass may have moved ids to queued / read
			return
		}
	}
}

// lookupWait is how long a follower waits to look its file up again after a lookup with no reliable answer (it failed, what
// it found could not be read, or the owner could not be asked): it doubles with every one in a row, up to every, since a
// lookup scans directories and may run to its timeout holding the entry. 0: the answer was good.
func lookupWait(prev time.Duration, status string, err error, every time.Duration) time.Duration {
	if err == nil && status != "unknown" {
		return 0
	}
	return min(max(defaultLookupRetry, 2*prev), every)
}

// quiet reports whether a full pass can be skipped: the source is a plain transcript (not an execution's worker, whose light has
// its own cheap path), a pass was made less than fullEvery ago, the file is the size that pass saw and the agent module's
// generation is the one it saw. Anything the gate cannot read (a size error, no generation source) is not quiet.
func (m *Module) quiet(light LightSource, src convfeed.Source, passAt time.Time, passSize int64, passGen uint64) bool {
	gs, ok := light.(LightGenerationSource)
	if !ok || src.File == nil || passAt.IsZero() || src.Backend == "execution" || time.Since(passAt) >= m.fullEvery() {
		return false
	}
	size, err := src.File.Size()
	return err == nil && size == passSize && gs.LightGeneration() == passGen
}

// fileSize and lightGeneration are the two readings the gate compares; -1 and 0 where there is none.
func (m *Module) fileSize(src convfeed.Source) int64 {
	if src.File == nil {
		return -1
	}
	if size, err := src.File.Size(); err == nil {
		return size
	}
	return -1
}

func lightGeneration(light LightSource) uint64 {
	if gs, ok := light.(LightGenerationSource); ok {
		return gs.LightGeneration()
	}
	return 0
}

// push sends what the entry gained since the last frame. A slow reader gets fewer, larger frames: while the queue is
// half full nothing is sent and the changes keep coalescing in the entry's revisions.
func (c *wsConn) push() bool {
	if len(c.out) >= cap(c.out)/2 {
		return true
	}
	inc := c.entry.Increment(c.epoch, c.sentRev)
	if inc.Stale {
		return c.enqueue("conversation.reset", map[string]any{}) && c.sendSnapshot()
	}
	_, rev, err := convfeed.ParseCursor(inc.Cursor)
	if err != nil || rev == c.sentRev {
		return true
	}
	body, ok := c.m.encodeIncrement(c.m.echoEntry(c.p, c.entry), inc, c.sid, c.hostID, frameOverhead)
	if !ok { // too big for one frame
		return c.enqueue("conversation.reset", map[string]any{}) && c.sendSnapshot()
	}
	c.sentRev = rev
	if !c.pushCapsFor(inc.Header) { // before the header frame: send follows the live state that header reports
		return false
	}
	if len(inc.Changes) == 0 {
		return c.enqueue("conversation.header", map[string]any{"header": headerOf(inc.Header), "cursor": inc.Cursor})
	}
	return c.enqueue("conversation.changes", json.RawMessage(body))
}

// writeLoop is the only writer: it drains the queue and keeps the connection alive with pings.
func (c *wsConn) writeLoop() {
	defer c.shutdown()
	var seq uint64
	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case f := <-c.out:
			seq++
			b, err := json.Marshal(frame{Type: f.typ, Seq: seq, Value: f.value})
			if err != nil { // cannot happen for our own types; never leave a gap in seq
				log.Printf("[conversation] encode %s frame: %v", f.typ, err)
				return
			}
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.TextMessage, b); err != nil {
				return
			}
		case <-ping.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// readLoop reads (and discards) client messages: it exists to see the client leave and to run the pong deadline.
func (c *wsConn) readLoop() {
	defer c.shutdown()
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})
	for {
		if _, _, err := c.conn.ReadMessage(); err != nil {
			return
		}
	}
}

// cheapLight reads the current light of the frame the last full lookup confirmed, so a change of the pane's light
// reaches the stream within one poll instead of one full re-resolve. A source that is not live keeps what the
// resolver said ("ended" / "unknown"), and so does one the cheap lookup cannot place; a source resolved in the same
// tick is already current and ignores the reading.
func cheapLight(light LightSource, src convfeed.Source, have bool, sid string) (status string, ok bool, frameID string) {
	if light == nil || !have || !src.Live || src.FrameID == "" {
		return "", false, ""
	}
	st, ok := light.LightStatus(sid, src.FrameID)
	if !ok || st == "" {
		return "", false, ""
	}
	return st, true, src.FrameID
}

// capsOf reads the header once, so backend and live come from the same reading.
func capsOf(c *wsConn) *convmodel.Capabilities {
	h := c.entry.Header()
	return c.p.capabilities(c.sid, h.Backend, headerLive(h))
}
