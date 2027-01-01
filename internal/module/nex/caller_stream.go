package nex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// callerMaxStreams is how many event streams a caller can have open. Without a Last-Event-ID each reads the whole event table.
const callerMaxStreams = 4

// callerStreamsPerHour is how many a caller can open in an hour. The engine writes two events for each, one when it opens and one
// when it closes, into the table that is everybody's.
const callerStreamsPerHour = 120

// callerStreams is the open event streams, by caller. The zero value is ready.
type callerStreams struct {
	mu      sync.Mutex
	stopped bool
	open    map[string]map[*context.CancelFunc]struct{}
	opened  map[string][]time.Time // the last hour's, oldest first: callerStreamsPerHour at most
	now     func() time.Time       // time.Now when nil
}

var (
	errTooManyStreams = errors.New("nex: caller streams: as many as a caller may have")
	errStreamsStopped = errors.New("nex: caller streams: stopped")
	errStreamEnded    = errors.New("nex: caller streams: ended before it began")
)

// add enters a stream that cancel ends.
func (s *callerStreams) add(callerID string, cancel context.CancelFunc) (release func(), err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return nil, errStreamsStopped
	}
	if len(s.open[callerID]) >= callerMaxStreams {
		return nil, errTooManyStreams
	}
	if s.open == nil {
		s.open = map[string]map[*context.CancelFunc]struct{}{}
	}
	if s.open[callerID] == nil {
		s.open[callerID] = map[*context.CancelFunc]struct{}{}
	}
	s.open[callerID][&cancel] = struct{}{}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if delete(s.open[callerID], &cancel); len(s.open[callerID]) == 0 {
			delete(s.open, callerID)
		}
	}, nil
}

// count counts a stream that has been entered, and that ctx is of, for the hour: it goes to the engine next. retry is when there can
// be another, if it cannot go. One that has ended since is not counted, so nothing is kept of a revoked caller.
func (s *callerStreams) count(ctx context.Context, callerID string) (retry time.Duration, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return 0, errStreamsStopped
	}
	if ctx.Err() != nil {
		return 0, errStreamEnded
	}
	now := time.Now()
	if s.now != nil {
		now = s.now()
	}
	hour := slices.DeleteFunc(s.opened[callerID], func(t time.Time) bool { return now.Sub(t) >= time.Hour })
	if len(hour) >= callerStreamsPerHour {
		return hour[0].Add(time.Hour).Sub(now), errTooManyStreams
	}
	if s.opened == nil {
		s.opened = map[string][]time.Time{}
	}
	s.opened[callerID] = append(hour, now)
	return 0, nil
}

// closeAll ends a revoked caller's streams and forgets it.
func (s *callerStreams) closeAll(callerID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.opened, callerID)
	for cancel := range s.open[callerID] {
		(*cancel)()
	}
}

// stop ends every stream and lets no other open: the daemon's shutdown waits for the requests that are open.
func (s *callerStreams) stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	for _, streams := range s.open {
		for cancel := range streams {
			(*cancel)()
		}
	}
}

// handleStream is the events of one execution of the caller's as they happen (caller token spec §7.4).
func (g *callerGateway) handleStream(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	var req *http.Request
	release := func() {}
	defer func() { release() }()
	g.limited(func(w http.ResponseWriter, r *http.Request) { // until it is a stream it is a request like the others
		if req = g.streamRequest(w, r, ctx); req == nil {
			return
		}
		p, _ := nexcallers.PrincipalFrom(r.Context())
		leave, err := g.m.callerStreams.add(p.ID, cancel)
		if err != nil {
			req = nil
			g.noStream(w, r, 0, err)
			return
		}
		release = leave
		if !g.mayStream(w, r, ctx, p.ID) {
			req = nil
		}
	})(w, r)
	if req == nil {
		return
	}

	// A client that has stopped reading holds the engine in a write, where it does not see the context end.
	unblocked := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(unblocked)
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now())
	})
	defer func() {
		if !stop() {
			<-unblocked // w is not to be used once this has returned
		}
	}()
	out := &callerStream{w: w, ctx: ctx, cancel: cancel, header: http.Header{}, refused: newBufferedResponse(listBodyLimit)}
	panicked := false
	http.StripPrefix(RoutePrefix, recoverer(func(string, ...any) {
		panicked = true
		g.log(r, "the engine panicked")
	}, g.m.sys.handler)).ServeHTTP(out, req)
	switch {
	case out.started: // nothing more can be said
	case panicked:
		callerError(w, http.StatusInternalServerError, "engine_error")
	case out.refused.code()/100 == 2:
		callerError(w, http.StatusBadGateway, "engine_error")
	default:
		callerRefusal(w, out.refused)
	}
}

// streamRequest is what the engine is asked for, nil if it is not to be asked, and that is answered.
func (g *callerGateway) streamRequest(w http.ResponseWriter, r *http.Request, ctx context.Context) *http.Request {
	if r.Method != http.MethodGet { // the route takes HEAD too, which has no body to stream into
		callerError(w, http.StatusForbidden, "caller_forbidden")
		return nil
	}
	if r.ContentLength != 0 {
		callerError(w, http.StatusBadRequest, "body_not_allowed")
		return nil
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err == nil && (len(q["execution_id"]) != 1 || q.Get("execution_id") == "") {
		callerError(w, http.StatusBadRequest, "execution_id_required")
		return nil
	}
	q, ok := g.query(w, r, oneOf("execution_id", "kind"))
	if !ok {
		return nil
	}
	if q["kind"], ok = callerKinds(q["kind"]); !ok {
		callerError(w, http.StatusBadRequest, "kind_not_allowed")
		return nil
	}
	last, resumes := r.Header["Last-Event-Id"]
	if resumes {
		if n, err := strconv.ParseInt(last[0], 10, 64); len(last) != 1 || err != nil || n < 0 {
			callerError(w, http.StatusBadRequest, "bad_last_event_id")
			return nil
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, RoutePrefix+"/v1/events?"+q.Encode(), nil)
	if err != nil {
		callerError(w, http.StatusBadRequest, "bad_query")
		return nil
	}
	if resumes {
		req.Header.Set("Last-Event-ID", last[0])
	}
	r.SetPathValue("id", q.Get("execution_id")) // for owned
	return req
}

// mayStream says whether a stream that has been entered goes to the engine, and counts it. False when that is answered.
func (g *callerGateway) mayStream(w http.ResponseWriter, r *http.Request, ctx context.Context, callerID string) bool {
	if _, ok := g.owned(w, r.WithContext(ctx)); !ok {
		if a, ok := w.(*callerAnswer); ok && a.status == 0 { // it ended meanwhile, which count says the reason of
			_, err := g.m.callerStreams.count(ctx, callerID)
			g.noStream(w, r, 0, err)
		}
		return false
	}
	// Again, now that a revocation finds this stream: one that came before it was entered is seen here.
	switch c, err := g.m.callers.Get(callerID); {
	case errors.Is(err, callerdb.ErrNotFound) || err == nil && c.RevokedAt != 0:
		callerError(w, http.StatusUnauthorized, "unauthorized")
		return false
	case err != nil:
		g.log(r, "reading the caller failed")
		callerError(w, http.StatusServiceUnavailable, "nex_unavailable")
		return false
	}
	retry, err := g.m.callerStreams.count(ctx, callerID)
	if err != nil {
		g.noStream(w, r, retry, err)
	}
	return err == nil
}

// noStream answers what callerStreams refused.
func (g *callerGateway) noStream(w http.ResponseWriter, r *http.Request, retry time.Duration, err error) {
	switch {
	case r.Context().Err() != nil: // the client is gone
	case errors.Is(err, errStreamsStopped):
		callerError(w, http.StatusServiceUnavailable, "nex_unavailable")
	case errors.Is(err, errStreamEnded): // by a revocation
		callerError(w, http.StatusUnauthorized, "unauthorized")
	default:
		if retry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int((retry+time.Second-1)/time.Second)))
		}
		callerError(w, http.StatusTooManyRequests, "too_many_streams")
	}
}

// callerStream passes on the engine's event stream frame by frame, each as callerEvent leaves it. Until the engine has begun one
// with a 200, what it answers is kept back.
type callerStream struct {
	w       http.ResponseWriter
	ctx     context.Context // nothing is passed on once it has ended
	cancel  context.CancelFunc
	header  http.Header
	started bool
	refused *bufferedResponse
	pending []byte // the beginning of a frame
}

func (s *callerStream) Header() http.Header { return s.header }

func (s *callerStream) WriteHeader(status int) {
	if s.started || status != http.StatusOK || s.refused.status != 0 {
		s.refused.WriteHeader(status)
		return
	}
	s.started = true
	if a, ok := s.w.(*callerAnswer); ok {
		a.limit = 0
	}
	s.w.Header().Set("Content-Type", "text/event-stream")
	s.w.Header().Set("X-Accel-Buffering", "no")
	s.w.WriteHeader(http.StatusOK)
}

func (s *callerStream) Flush() {
	if s.started && s.ctx.Err() == nil {
		_ = http.NewResponseController(s.w).Flush()
	}
}

func (s *callerStream) Write(b []byte) (int, error) {
	if !s.started {
		return s.refused.Write(b)
	}
	rest := b // the engine writes a frame at once, so a large one is not copied here
	if len(s.pending) > 0 {
		rest = append(s.pending, b...)
	}
	for {
		frame, after, whole := bytes.Cut(rest, []byte("\n\n"))
		if !whole {
			break
		}
		if frame = callerFrame(frame); frame != nil {
			if err := s.ctx.Err(); err != nil {
				return 0, err
			}
			if _, err := s.w.Write(frame); err != nil {
				s.cancel()
				return 0, err
			}
		}
		rest = after
	}
	s.pending = bytes.Clone(rest)
	if len(rest) == 0 {
		s.pending = nil // not to hold a large event for as long as the stream is quiet
	}
	if len(s.pending) > listBodyLimit {
		s.cancel()
		return 0, errors.New("nex: caller stream: a frame without an end")
	}
	return len(b), nil
}

// callerFrame is one frame as a caller gets it, with its end, nil for one it does not. Only the lines known here are passed on.
func callerFrame(frame []byte) []byte {
	if bytes.Equal(frame, []byte(": keepalive")) {
		return []byte(": keepalive\n\n")
	}
	var id, kind, data []byte
	for line := range bytes.SplitSeq(frame, []byte("\n")) {
		name, value, _ := bytes.Cut(line, []byte(": "))
		switch string(name) {
		case "id":
			id = value
		case "event":
			kind = value
		case "data":
			data = value
		}
	}
	payload, ok := callerEvent(string(kind), data)
	if !ok {
		return nil
	}
	var out bytes.Buffer
	out.Grow(len(frame) + len("\n\n")) // once: a payload is as large as it likes
	if id != nil {
		fmt.Fprintf(&out, "id: %s\n", id)
	}
	fmt.Fprintf(&out, "event: %s\ndata: ", kind)
	if json.Compact(&out, payload) != nil { // a CR between tokens would end the line for the client
		return nil
	}
	out.WriteString("\n\n")
	return out.Bytes()
}
