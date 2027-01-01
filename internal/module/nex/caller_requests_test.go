package nex

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

// asker sends the gateway requests side by side.
func asker(m *Module) func(callerID, target string) chan *httptest.ResponseRecorder {
	gateway := m.CallerGateway()
	return func(callerID, target string) chan *httptest.ResponseRecorder {
		out := make(chan *httptest.ResponseRecorder, 1)
		r := httptest.NewRequest("GET", RoutePrefix+target, nil)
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
	reached, release := make(chan struct{}), make(chan struct{})
	f := newGatewayFixture(t, nil)
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case reached <- struct{}{}:
			<-release
		default:
		}
		w.Write([]byte(`{}`))
	})
	f.m.listWait = time.Hour
	ask := asker(f.m)
	var open []chan *httptest.ResponseRecorder
	for range callerMaxRequests {
		open = append(open, ask(f.id, "/v1/capabilities"))
	}
	<-reached
	// one has the slot; the others wait for it, and are in when a fifth is refused
	waitFor(t, "the fifth to be refused", func() bool {
		rec := httptest.NewRecorder()
		select {
		case rec = <-ask(f.id, "/v1/host"):
		case <-time.After(time.Second):
		}
		return rec.Code == 429 && errorOf(rec) == "too_many_requests"
	})
	assert.Equal(t, 429, answerOf(t, ask(f.id, "/v1/events?execution_id="+rowMine)).Code, "finding a stream's owner is one too")
	assert.Equal(t, 403, answerOf(t, ask(otherID, "/v1/host")).Code, "another caller has its own")
	close(release)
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
	f.m.callerEngineWait, f.m.listWait = 10*time.Millisecond, 10*time.Millisecond
	ask := asker(f.m)
	for range 3 {
		rec := answerOf(t, ask(f.id, "/v1/capabilities"))
		assert.Equal(t, 503, rec.Code)
		assert.Equal(t, "nex_busy", errorOf(rec))
	}
	assert.Len(t, calls, 1, "one read at a time, also when it is late")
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

// The time of one answer is not that of the next on the same connection.
func TestCallerRequests_KeepAlive(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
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
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(200)
		io.WriteString(w, "event: result\ndata: 1\n\n")
	})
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
