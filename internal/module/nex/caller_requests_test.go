package nex

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

// watchedCtx tells when somebody waits for its end. In the gateway that is inSlot, once the request is one of the caller's few.
type watchedCtx struct {
	context.Context
	watched func()
}

func (c watchedCtx) Done() <-chan struct{} {
	c.watched()
	return c.Context.Done()
}

// asker sends the gateway requests side by side.
func asker(m *Module) func(callerID, target string) chan *httptest.ResponseRecorder {
	ask := watchedAsker(m)
	return func(callerID, target string) chan *httptest.ResponseRecorder { return ask(callerID, target, func() {}) }
}

func watchedAsker(m *Module) func(callerID, target string, watched func()) chan *httptest.ResponseRecorder {
	gateway := m.CallerGateway()
	return func(callerID, target string, watched func()) chan *httptest.ResponseRecorder {
		out := make(chan *httptest.ResponseRecorder, 1)
		r := httptest.NewRequest("GET", RoutePrefix+target, nil)
		r = r.WithContext(watchedCtx{r.Context(), watched})
		go func() {
			rec := httptest.NewRecorder()
			gateway.ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: callerID})))
			out <- rec
		}()
		return out
	}
}

func answerOf(t *testing.T, out chan *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case rec := <-out:
		return rec
	case <-time.After(20 * time.Second):
		t.Fatal("no answer")
		return nil
	}
}

func TestCallerRequests_Limit(t *testing.T) {
	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	defer release()
	f := newGatewayFixture(t, nil)
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-gate
		w.Write([]byte(`{}`))
	})
	f.m.listWait, f.m.callerEngineWait = time.Hour, time.Hour // none of them ends before it is let go
	watchedAsk := watchedAsker(f.m)
	ask := func(callerID, target string) chan *httptest.ResponseRecorder {
		return watchedAsk(callerID, target, func() {})
	}
	var open []chan *httptest.ResponseRecorder
	for range callerMaxRequests {
		in := make(chan struct{})
		out := watchedAsk(f.id, "/v1/capabilities", sync.OnceFunc(func() { close(in) }))
		select {
		case <-in: // one has the slot, and the others wait for it
		case rec := <-out:
			t.Fatalf("answered %d", rec.Code)
		}
		open = append(open, out)
	}
	fifth := answerOf(t, ask(f.id, "/v1/host")) // not asked before: it would be one of the four while it lasts
	assert.Equal(t, 429, fifth.Code)
	assert.Equal(t, "too_many_requests", errorOf(fifth))
	assert.Equal(t, 429, answerOf(t, ask(f.id, "/v1/events?execution_id="+rowMine)).Code, "finding a stream's owner is one too")
	assert.Equal(t, 429, answerOf(t, ask(f.id, "/v1/events?bad=%zz")).Code, "and so is reading what it asks for")
	assert.Equal(t, 403, answerOf(t, ask(otherID, "/v1/host")).Code, "another caller has its own")
	release()
	for _, out := range open {
		assert.Equal(t, 200, answerOf(t, out).Code)
	}
	assert.Equal(t, 403, answerOf(t, ask(f.id, "/v1/host")).Code, "they are over")
}

// An engine that does not look at its context keeps the slot until it is done, and nobody waits for it.
func TestCallerRequests_EngineStuck(t *testing.T) {
	release, calls := make(chan struct{}), make(chan struct{}, 10)
	f := newGatewayFixture(t, nil)
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls <- struct{}{}
		<-release
		w.Write([]byte(`{}`))
	})
	f.m.callerEngineWait, f.m.listWait = 10*time.Millisecond, time.Hour // the first has the slot, however slow the host is
	ask := asker(f.m)
	for range 3 {
		rec := answerOf(t, ask(f.id, "/v1/capabilities"))
		assert.Equal(t, 503, rec.Code)
		assert.Equal(t, "nex_busy", errorOf(rec))
		f.m.listWait = 10 * time.Millisecond
	}
	<-calls // the first may have given up before its read had begun
	assert.Empty(t, calls, "one read at a time, also when it is late")
	close(release)
	f.m.listWait, f.m.callerEngineWait = 10*time.Second, 10*time.Second
	assert.Equal(t, 200, answerOf(t, ask(f.id, "/v1/capabilities")).Code)
}

// A panic in the engine's store has no handler of net/http's above it.
func TestCallerRequests_StorePanic(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	f.m.sys.store = nil
	rec := f.get("/v1/executions/" + rowMine)
	assert.Equal(t, 500, rec.Code)
	assert.Equal(t, "engine_error", errorOf(rec))
	assert.Equal(t, 200, f.get("/v1/capabilities").Code, "the slot is free")
}

// A client that does not take its answer is dropped, and its request is over.
func TestCallerRequests_SlowClient(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{"id":"`+strings.Repeat("x", 16<<20)+`"}`))
	f.m.callerWriteWait = 50 * time.Millisecond
	gateway, over := f.m.CallerGateway(), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		gateway.ServeHTTP(w, f.request("/v1/executions/"+rowMine))
		close(over)
	}))
	defer srv.Close()
	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	require.NoError(t, err)
	defer conn.Close() // before the server, which waits for its requests
	_, err = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	require.NoError(t, err)
	select {
	case <-over:
	case <-time.After(20 * time.Second):
		t.Error("still writing")
	}
}

// timedWriter counts the times a client is given to take what is written.
type timedWriter struct {
	*httptest.ResponseRecorder
	given int
}

func (w *timedWriter) SetWriteDeadline(time.Time) error {
	w.given++
	return nil
}

// Every answer has its time but a stream that has begun.
func TestCallerRequests_EveryAnswerTimed(t *testing.T) {
	given := func(gateway http.Handler, r *http.Request, status int) int {
		w := &timedWriter{ResponseRecorder: httptest.NewRecorder()}
		gateway.ServeHTTP(w, r)
		assert.Equal(t, status, w.Code, r.URL)
		return w.given
	}
	f := newGatewayFixture(t, answerWith(200, `{}`))
	assert.Equal(t, 1, given(f.m.CallerGateway(), f.request("/v1/capabilities"), 200))
	assert.Equal(t, 1, given(f.m.CallerGateway(), f.request("/v1/events?bad=x"), 400))
	assert.Equal(t, 0, given(f.m.CallerGateway(), f.request("/v1/events?execution_id="+rowMine), 200))

	g := &callerGateway{m: f.m, slot: make(chan struct{}, 1), requests: callerRequests{open: map[string]int{f.id: callerMaxRequests}}}
	full := f.m.callerHandler(g.requests.limited(func(http.ResponseWriter, *http.Request) { t.Error("let in") }))
	assert.Equal(t, 1, given(full, f.request("/x"), 429))

	broken := newCallersFixture(t, errors.New("boom"))
	svc, ok := broken.m.core.Registry.Get(CallerGatewayKey)
	require.True(t, ok)
	assert.Equal(t, 1, given(svc.(http.Handler), f.request("/v1/executions"), 503))
}

// Without an engine too, a body that never comes holds up neither the answer nor the connection.
func TestCallerRequests_BodyNoEngine(t *testing.T) {
	f := newCallersFixture(t, errors.New("boom"))
	svc, ok := f.m.core.Registry.Get(CallerGatewayKey)
	require.True(t, ok)
	srv := httptest.NewServer(svc.(http.Handler))
	defer srv.Close()
	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, conn.SetDeadline(time.Now().Add(20*time.Second)))
	_, err = io.WriteString(conn, "POST "+RoutePrefix+"/v1/executions HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nab")
	require.NoError(t, err)
	answer, err := io.ReadAll(conn)
	assert.NoError(t, err, "answered and closed")
	assert.Contains(t, string(answer), "503 Service Unavailable")
}

// The time of one answer is not that of the next on the same connection.
func TestCallerRequests_KeepAlive(t *testing.T) {
	f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/events" {
			w.WriteHeader(200)
			io.WriteString(w, "event: result\ndata: 1\n\n")
			return
		}
		io.WriteString(w, "{}")
	})
	f.m.callerWriteWait = 50 * time.Millisecond
	srv := serveCaller(t, f.m)
	conns := 0
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		conns++
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}}}
	defer client.CloseIdleConnections()
	get := func(path string) (*http.Response, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		t.Cleanup(cancel)
		req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+RoutePrefix+path, nil)
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", f.id)
		return client.Do(req)
	}
	resp, err := get("/v1/capabilities")
	require.NoError(t, err)
	_, err = io.Copy(io.Discard, resp.Body)
	require.NoError(t, err)
	resp.Body.Close()
	<-time.After(2 * f.m.callerWriteWait) // the first one's time is over

	// a stream sets no time of its own, so one that was left would end it
	resp, err = get("/v1/events?execution_id=" + rowMine)
	require.NoError(t, err)
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	assert.NoError(t, err)
	assert.Equal(t, "event: result\ndata: 1\n\n", string(body))
	assert.Equal(t, 1, conns, "one connection")
}

func TestCallerStream_Rate(t *testing.T) {
	f := newGatewayFixture(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
	now := time.UnixMilli(1_800_000_000_000)
	start := now
	f.m.callerStreams.now = func() time.Time { return now }
	open := func() *httptest.ResponseRecorder { return f.get("/v1/events?execution_id=" + rowMine) }
	require.Equal(t, 404, f.get("/v1/events?execution_id="+rowOther).Code, "does not count")
	for i := range callerStreamsPerHour {
		require.Equal(t, 200, open().Code, i)
		now = now.Add(time.Second)
	}
	asked := len(f.asked)
	now = start.Add(time.Hour - 1500*time.Millisecond)
	for range 2 {
		rec := open()
		assert.Equal(t, 429, rec.Code)
		assert.Equal(t, "too_many_streams", errorOf(rec))
		assert.Equal(t, "2", rec.Header().Get("Retry-After"))
	}
	assert.Len(t, f.asked, asked, "the engine is not asked")
	now = start.Add(time.Hour)
	assert.Equal(t, 200, open().Code, "the first is an hour ago")
	assert.Equal(t, 429, open().Code, "and only the first")

	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code)
	assert.Empty(t, f.m.callerStreams.opened, "a revoked caller is forgotten")
	now = now.Add(2 * time.Hour)
	assert.Equal(t, 401, open().Code)
	assert.Empty(t, f.m.callerStreams.opened)
}

// One that does not get to the engine does not count, whatever kept it.
func TestCallerStream_RateOnlyEngine(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, ""))
	require.NoError(t, f.m.callers.Close())
	assert.Equal(t, 503, f.get("/v1/events?execution_id="+rowMine).Code)
	assert.Empty(t, f.m.callerStreams.opened)
	assert.Empty(t, f.m.callerStreams.open)

	// a revocation between the last look at the caller and the engine
	s, ctx, cancel := &callerStreams{}, context.Background(), context.CancelFunc(nil)
	ctx, cancel = context.WithCancel(ctx)
	release, err := s.add("a", cancel)
	require.NoError(t, err)
	defer release()
	s.closeAll("a")
	_, err = s.count(ctx, "a")
	assert.ErrorIs(t, err, errStreamEnded)
	assert.Empty(t, s.opened)
}
