package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
)

const (
	defaultTurns = 20
	maxTurns     = 200
	// envelopeSlack covers what varies in the envelope around the turns (digits of the indexes and counts).
	envelopeSlack = 512
	// maxItemID bounds the item id an `around` names (ids are short; nothing legitimate is longer).
	maxItemID = 256
)

var sessionIDRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type headerJSON struct {
	Title    string              `json:"title"`
	Status   string              `json:"status"`
	Backend  string              `json:"backend"`
	Usage    *convmodel.Usage    `json:"usage,omitempty"`
	Live     bool                `json:"live"`
	Queued   []queuedJSON        `json:"queued,omitempty"`
	QueueCut bool                `json:"queue_cut,omitempty"` // Queued may be missing rows (convfeed.Header.QueueCut, or the owner lookup failed)
	Settings *convmodel.Settings `json:"settings,omitempty"`
	// Background is the work Claude Code still runs in the background (its last Stop's background_tasks), by kind; only while the conversation
	// is live and something runs.
	Background *backgroundJSON `json:"background,omitempty"`
}

type backgroundJSON struct {
	Shell    int `json:"shell,omitempty"`
	Subagent int `json:"subagent,omitempty"`
	Other    int `json:"other,omitempty"`
}

// queuedJSON is one message waiting in Claude Code's own queue; the deck shows it grey at the tail until it is read.
type queuedJSON struct {
	Text   string `json:"text"`
	At     int64  `json:"at"`
	Source string `json:"source"`
	From   string `json:"from,omitempty"` // a peer entry's sender
}

type windowJSON struct {
	FirstIndex    int  `json:"first_index"`
	LastIndex     int  `json:"last_index"`
	TotalTurns    int  `json:"total_turns"`
	HasMoreBefore bool `json:"has_more_before"`
	// Predecessor is the session this one replaced (a relay or a /clear), so a client can scroll on into its transcript.
	// Present in every snapshot (first page, before=, around=, the WebSocket's), never in increments; absent when none is known.
	Predecessor *predecessorJSON `json:"predecessor,omitempty"`
}

// predecessorJSON: kind is "relay" (a session_lineage row) or "clear" (a recorded /clear); at is unix ms.
type predecessorJSON struct {
	SessionID string `json:"session_id"`
	Kind      string `json:"kind"`
	At        int64  `json:"at"`
}

type snapshotJSON struct {
	Reset        bool             `json:"reset,omitempty"`
	Conversation conversationJSON `json:"conversation"`
	Header       headerJSON       `json:"header"`
	Window       windowJSON       `json:"window"`
	Cursor       string           `json:"cursor"`
	// Stages is where each message this session was sent is on its way (stages.go); absent when the ledger holds none.
	Stages []stageJSON `json:"stages,omitempty"`
}

func headerOf(h convfeed.Header) headerJSON {
	// A queue that outlives its session (it ended, or the pane is gone) is a leftover, not a pending message: it is
	// omitted. The SPA likewise draws `queued` only while the conversation is running or waiting.
	var q []queuedJSON
	var cut bool
	if h.Live && h.Status != "ended" {
		cut = h.QueueCut
		for _, m := range h.Queued {
			q = append(q, queuedJSON{Text: m.Text, At: m.At, Source: m.Source, From: m.From})
		}
	} else if h.Status == "unknown" && !h.Live {
		// A failed lookup leaves the queue unknown. It follows Status alone, whose change moves the header's revision.
		cut = true
	}
	// Background work is likewise only meaningful while the session lives; a zero count is omitted.
	var bg *backgroundJSON
	if h.Live && h.Status != "ended" && !h.Background.Zero() {
		bg = &backgroundJSON{Shell: h.Background.Shell, Subagent: h.Background.Subagent, Other: h.Background.Other}
	}
	return headerJSON{Title: h.Title, Status: h.Status, Backend: h.Backend, Usage: h.Usage, Live: h.Live, Queued: q, QueueCut: cut, Settings: h.Settings, Background: bg}
}

func writeJSON(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(body)
}

func writeError(w http.ResponseWriter, status int, code string) {
	b, _ := json.Marshal(map[string]string{"error": code})
	writeJSON(w, status, b)
}

// intParam parses an optional non-negative integer query value.
func intParam(w http.ResponseWriter, r *http.Request, name, errCode string, def, min, max int) (int, bool) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, true
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < min || n > max {
		writeError(w, http.StatusBadRequest, errCode)
		return 0, false
	}
	return n, true
}

// handleSnapshot answers GET /api/conversations/{provider}/{session_id}?turns=N&before=I. Every validation happens
// before the cache is touched (and so before any file is opened).
func (m *Module) handleSnapshot(w http.ResponseWriter, r *http.Request) {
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
	if q.Has("after") && q.Has("turns") {
		writeError(w, http.StatusBadRequest, "turns_and_after") // an increment has no window to shape
		return
	}
	if q.Has("after") && (q.Has("before") || q.Has("around")) {
		writeError(w, http.StatusBadRequest, "bad_query")
		return
	}
	if q.Has("around") && q.Has("before") {
		writeError(w, http.StatusBadRequest, "before_and_around")
		return
	}
	var afterEpoch string
	var afterRev uint64
	if q.Has("after") {
		var err error
		if afterEpoch, afterRev, err = convfeed.ParseCursor(q.Get("after")); err != nil {
			writeError(w, http.StatusBadRequest, "bad_cursor")
			return
		}
	}
	around := q.Get("around")
	if q.Has("around") && (around == "" || len(around) > maxItemID) {
		writeError(w, http.StatusBadRequest, "bad_around")
		return
	}
	turns, ok := intParam(w, r, "turns", "bad_turns", defaultTurns, 1, maxTurns)
	if !ok {
		return
	}
	before, ok := intParam(w, r, "before", "bad_before", -1, 0, int(^uint32(0)>>1))
	if !ok {
		return
	}

	entry, release, err := p.cache.Acquire(r.Context(), sid)
	if err != nil {
		if errors.Is(err, convfeed.ErrBusy) {
			writeError(w, http.StatusServiceUnavailable, "busy")
		}
		return // a cancelled request has nobody to answer
	}
	defer release()

	kind := "newest"
	switch {
	case q.Has("after"):
		kind = "resume"
	case q.Has("around"):
		kind = "around"
	case before >= 0:
		kind = "older"
	}
	trace := m.traceRead(began, p, sid, kind, entry)
	defer trace.finish(r.Context()) // every failing path; the answers below finish before they are written

	if err := trace.exclusive(r.Context(), entry, func() error { return m.refreshTraced(r.Context(), p, entry, sid, trace) }); err != nil {
		m.writeRefreshError(w, r, err)
		return
	}

	hostID := m.hostID()
	reset := false
	if q.Has("after") {
		inc := entry.Increment(afterEpoch, afterRev)
		if !inc.Stale {
			if body, ok := m.encodeIncrement(m.echoEntry(p, entry), inc, sid, hostID, 0); ok {
				trace.succeeded()
				trace.finish(r.Context())
				writeJSON(w, http.StatusOK, body)
				return
			}
		}
		reset = true // a cursor of another epoch, or a catch-up too big for one answer: a fresh snapshot instead
	}
	body, _, status, code := m.snapshotBody(p, entry, sid, hostID, capsForEntry(p, sid, entry), turns, before, around, q.Has("around"), reset, trace)
	if code != "" {
		writeError(w, status, code)
		return
	}
	trace.succeeded()
	trace.finish(r.Context())
	writeJSON(w, http.StatusOK, body)
}

// writeRefreshError answers a failed resolve-and-refresh (nothing for a request that is already gone).
func (m *Module) writeRefreshError(w http.ResponseWriter, r *http.Request, err error) {
	var re resolveError
	switch {
	case r.Context().Err() != nil: // the request is gone: nobody to answer
	case errors.Is(err, convfeed.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found")
	case errors.Is(err, convfeed.ErrFileChanged):
		writeError(w, http.StatusServiceUnavailable, "file_changed")
	case errors.As(err, &re):
		writeError(w, http.StatusInternalServerError, "resolve_failed")
	default:
		writeError(w, http.StatusInternalServerError, "read_failed")
	}
}

func (m *Module) hostID() string {
	m.core.CfgMu.RLock()
	defer m.core.CfgMu.RUnlock()
	return m.core.Cfg.HostID
}

// snapshotBody builds the snapshot answer (the same body for HTTP and for a WebSocket's snapshot frame): the window
// under the 4 MiB cap, the header and the cursor of one instant. On failure it returns the HTTP status and error code.
func (m *Module) snapshotBody(p provider, entry *convfeed.Entry, sid, hostID string, caps *convmodel.Capabilities, turns, before int, around string, hasAround, reset bool, trace *readTrace) (body []byte, cursor string, status int, code string) {
	m.observe(p, sid, entry)
	stages, _ := m.ledger(p).snapshot(sid, m.tuning().now())
	// paired before the entry is locked for the view (UserMessages takes the same lock); it sizes the window budget
	echo := m.echoIDs(sid, m.echoEntry(p, entry))
	if echo == nil {
		echo = map[string]string{}
	}
	pred := m.predecessorFor(p, sid) // read once and part of the envelope, so the 4 MiB trim leaves room for it
	build := func(h convfeed.Header, cursor string, turnList []convmodel.Turn, win convfeed.WindowResult, reset bool) snapshotJSON {
		return snapshotJSON{
			Reset: reset,
			Conversation: conversationJSON{
				Key:      convmodel.Key{HostID: hostID, Provider: p.name, SessionID: sid},
				Provider: p.name, Backend: h.Backend, Title: h.Title, Status: h.Status, Capabilities: caps, Usage: h.Usage, Settings: h.Settings, Turns: apiTurns(turnList, echo),
			},
			Header: headerOf(h),
			Window: windowJSON{FirstIndex: win.FirstIndex, LastIndex: win.LastIndex, TotalTurns: win.TotalTurns, HasMoreBefore: win.HasMoreBefore, Predecessor: pred},
			Cursor: cursor,
			Stages: stages,
		}
	}
	envelope := func(h convfeed.Header, cursor string) func([]byte) bool {
		empty, _ := json.Marshal(build(h, cursor, []convmodel.Turn{}, convfeed.WindowResult{}, reset))
		return func(turnArray []byte) bool { // the array replaces the "[]" of the empty body
			return len(empty)-2+len(turnArray)+envelopeSlack <= m.maxBody
		}
	}
	enc := func(t convmodel.Turn) ([]byte, error) { return encodeAPITurn(t, echo) }
	var view convfeed.View
	if hasAround {
		var found, shown bool
		view, found, shown = entry.ViewAround(turns, around, envelope, enc)
		trace.view(view.Waited, view.TotalTurns)
		if !found {
			return nil, "", http.StatusNotFound, "item_not_found"
		} else if !shown && !view.OverBudget {
			return nil, "", http.StatusUnprocessableEntity, "item_not_shown" // its turn is over the cap and the item was dropped
		}
	} else {
		view = entry.View(turns, before, envelope, enc)
		trace.view(view.Waited, view.TotalTurns)
	}
	if view.OverBudget {
		return nil, "", http.StatusInternalServerError, "too_large"
	}
	if view.Turns == nil {
		view.Turns = []convmodel.Turn{}
	}
	// paired again now that the view is taken: a message that landed after the first pairing and is in the view (its cursor is
	// past it, so no increment would carry it) still gets its id; the first pairing only sized the window
	sized := make(map[string]string, len(echo))
	for id, cm := range echo {
		sized[id] = cm
	}
	for id, cm := range m.echoIDs(sid, m.echoEntry(p, entry)) {
		echo[id] = cm
	}
	body, err := json.Marshal(build(view.Header, view.Cursor, view.Turns, view.WindowResult, reset))
	if err == nil && len(body)+frameOverhead > m.maxBody { // the late ids were not part of the budget: drop them rather than pass the cap
		echo = sized
		body, err = json.Marshal(build(view.Header, view.Cursor, view.Turns, view.WindowResult, reset))
	}
	if err != nil {
		return nil, "", http.StatusInternalServerError, "encode_failed"
	}
	if len(body)+frameOverhead > m.maxBody { // a window with no turns never met the budget: a long title alone can pass the cap
		return nil, "", http.StatusInternalServerError, "too_large"
	}
	return body, view.Cursor, http.StatusOK, ""
}

type turnHeaderJSON struct {
	ID           string               `json:"id"`
	Index        int                  `json:"index"`
	StartedAt    int64                `json:"started_at"`
	EndedAt      *int64               `json:"ended_at,omitempty"`
	Outcome      convmodel.Outcome    `json:"outcome"`
	Error        *convmodel.TurnError `json:"error,omitempty"`
	DurationMS   *int64               `json:"duration_ms,omitempty"`
	OutputTokens int64                `json:"output_tokens,omitempty"`
	OmittedItems int                  `json:"omitted_items,omitempty"`
}

type changeJSON struct {
	Turn  turnHeaderJSON `json:"turn"`
	Items []indexedItem  `json:"items"`
}

type incrementJSON struct {
	Changes []changeJSON `json:"changes"`
	Header  headerJSON   `json:"header"`
	Cursor  string       `json:"cursor"`
}

// encodeIncrement is the answer to a valid cursor; ok is false when it would pass the body cap (the caller then
// answers a reset with a snapshot, which has its own way to fit).
func (m *Module) encodeIncrement(entry *convfeed.Entry, inc convfeed.Increment, sid, hostID string, overhead int) (body []byte, ok bool) {
	resp := incrementJSON{Changes: make([]changeJSON, 0, len(inc.Changes)), Header: headerOf(inc.Header), Cursor: inc.Cursor}
	echo := m.echoIDs(sid, entry)
	for _, c := range inc.Changes {
		t := c.Turn
		items := indexedItemsAt(c.Items, c.Indexes, echo)
		resp.Changes = append(resp.Changes, changeJSON{
			Turn:  turnHeaderJSON{ID: t.ID, Index: t.Index, StartedAt: t.StartedAt, EndedAt: t.EndedAt, Outcome: t.Outcome, Error: t.Error, DurationMS: t.DurationMS, OutputTokens: t.OutputTokens, OmittedItems: t.OmittedItems},
			Items: items,
		})
	}
	body, err := json.Marshal(resp)
	if err != nil || len(body)+overhead > m.maxBody { // overhead: what a WebSocket frame adds around the body
		return nil, false
	}
	return body, true
}

// resolveError marks a resolver failure that is not "not found".
type resolveError struct{ error }

// refresh resolves the transcript and feeds the entry from it. A file that shrinks under a read is retried once
// against a fresh resolution. Every opened file is closed on every path, panics included.
func (m *Module) refresh(ctx context.Context, p provider, entry *convfeed.Entry, sid string) error {
	_, err := m.refreshPath(ctx, p, entry, sid)
	return err
}

// refreshPath is refresh that also returns the transcript path of the last resolution that was read.
func (m *Module) refreshPath(ctx context.Context, p provider, entry *convfeed.Entry, sid string) (string, error) {
	return m.refreshRetried(ctx, p, entry, sid, nil)
}

// refreshTraced is refresh for the reads that are measured.
func (m *Module) refreshTraced(ctx context.Context, p provider, entry *convfeed.Entry, sid string, trace *readTrace) error {
	_, err := m.refreshRetried(ctx, p, entry, sid, trace)
	return err
}

func (m *Module) refreshRetried(ctx context.Context, p provider, entry *convfeed.Entry, sid string, trace *readTrace) (string, error) {
	var (
		path string
		err  error
	)
	for attempt := 0; attempt < 2; attempt++ {
		if path, err = m.refreshOnce(ctx, p, entry, sid, trace); !errors.Is(err, convfeed.ErrFileChanged) {
			return path, err
		}
	}
	return path, err
}

func (m *Module) refreshOnce(ctx context.Context, p provider, entry *convfeed.Entry, sid string, trace *readTrace) (string, error) {
	var asked time.Time
	if trace != nil {
		asked = time.Now()
	}
	src, err := p.resolve(ctx, sid)
	if trace != nil {
		trace.resolve += time.Since(asked)
		src.Stats = &trace.stats
	}
	if err != nil {
		if errors.Is(err, convfeed.ErrNotFound) || ctx.Err() != nil {
			return "", err
		}
		return "", resolveError{err}
	}
	defer src.Closer.Close()
	if _, err = entry.Refresh(ctx, src); err != nil {
		return src.Path, err
	}
	m.applyModState(p, entry, sid)
	return src.Path, nil
}
