package nex

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// callerMaxStreams is how many event streams a caller can have open. Without a Last-Event-ID each reads the whole event table.
const callerMaxStreams = 4

// callerStreams is the open event streams, by caller. The zero value is ready.
type callerStreams struct {
	mu   sync.Mutex
	open map[string]map[*context.CancelFunc]struct{}
}

// add enters a stream that cancel ends. False when the caller has as many as it may.
func (s *callerStreams) add(callerID string, cancel context.CancelFunc) (release func(), ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.open[callerID]) >= callerMaxStreams {
		return nil, false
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
	}, true
}

func (s *callerStreams) closeAll(callerID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for cancel := range s.open[callerID] {
		(*cancel)()
	}
}

// handleStream is the events of one execution of the caller's as they happen (caller token spec §7.4).
func (g *callerGateway) handleStream(w http.ResponseWriter, r *http.Request) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err == nil && (len(q["execution_id"]) != 1 || q.Get("execution_id") == "") {
		callerError(w, http.StatusBadRequest, "execution_id_required")
		return
	}
	q, ok := g.query(w, r, oneOf("execution_id", "kind"))
	if !ok {
		return
	}
	if q["kind"], ok = callerKinds(q["kind"]); !ok {
		callerError(w, http.StatusBadRequest, "kind_not_allowed")
		return
	}
	last, resumes := r.Header["Last-Event-Id"]
	if resumes {
		if n, err := strconv.ParseInt(last[0], 10, 64); len(last) != 1 || err != nil || n < 0 {
			callerError(w, http.StatusBadRequest, "bad_last_event_id")
			return
		}
	}
	r.SetPathValue("id", q.Get("execution_id"))
	if _, ok := g.owned(w, r); !ok {
		return
	}

	p, _ := nexcallers.PrincipalFrom(r.Context())
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	release, ok := g.m.callerStreams.add(p.ID, cancel)
	if !ok {
		callerError(w, http.StatusTooManyRequests, "too_many_streams")
		return
	}
	defer release()
	// Again, now that a revocation finds this stream: one that came before it was entered is seen here.
	switch c, err := g.m.callers.Get(p.ID); {
	case errors.Is(err, callerdb.ErrNotFound) || err == nil && c.RevokedAt != 0:
		callerError(w, http.StatusUnauthorized, "unauthorized")
		return
	case err != nil:
		g.log(r, "reading the caller failed")
		callerError(w, http.StatusServiceUnavailable, "nex_unavailable")
		return
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, RoutePrefix+"/v1/events?"+q.Encode(), nil)
	if err != nil {
		callerError(w, http.StatusBadRequest, "bad_query")
		return
	}
	if resumes {
		req.Header.Set("Last-Event-ID", last[0])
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
	out := &callerStream{w: w, cancel: cancel, header: http.Header{}, refused: newBufferedResponse(listBodyLimit)}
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

// callerStream passes on the engine's event stream frame by frame, each as callerEvent leaves it. Until the engine has begun one
// with a 200, what it answers is kept back.
type callerStream struct {
	w       http.ResponseWriter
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
	s.w.Header().Set("Content-Type", "text/event-stream")
	s.w.Header().Set("X-Accel-Buffering", "no")
	s.w.WriteHeader(http.StatusOK)
}

func (s *callerStream) Flush() {
	if s.started {
		_ = http.NewResponseController(s.w).Flush()
	}
}

func (s *callerStream) Write(b []byte) (int, error) {
	if !s.started {
		return s.refused.Write(b)
	}
	s.pending = append(s.pending, b...)
	for {
		frame, rest, whole := bytes.Cut(s.pending, []byte("\n\n"))
		if !whole {
			break
		}
		if frame = callerFrame(frame); frame != nil {
			if _, err := s.w.Write(append(frame, "\n\n"...)); err != nil {
				s.cancel()
				return 0, err
			}
		}
		s.pending = rest
	}
	if len(s.pending) > listBodyLimit {
		s.cancel()
		return 0, errors.New("nex: caller stream: a frame without an end")
	}
	return len(b), nil
}

// callerFrame is one frame as a caller gets it, nil for one it does not. Only the lines known here are passed on.
func callerFrame(frame []byte) []byte {
	if bytes.Equal(frame, []byte(": keepalive")) {
		return bytes.Clone(frame)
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
	var out []byte
	if id != nil {
		out = append(append(out, "id: "...), id...)
		out = append(out, '\n')
	}
	out = append(append(out, "event: "...), kind...)
	return append(append(out, "\ndata: "...), payload...)
}
