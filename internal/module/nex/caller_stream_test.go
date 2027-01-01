package nex

import (
	"bufio"
	"context"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	pdxconfig "github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
	"lab.protype.tw/wake/nexen/store"
)

func TestCallerStream_Request(t *testing.T) {
	f := newGatewayFixture(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
	for target, code := range map[string]string{
		"": "execution_id_required", "?execution_id=": "execution_id_required", "?kind=result": "execution_id_required",
		"?execution_id=" + rowMine + "&execution_id=" + rowMine: "execution_id_required",
		"?execution_id=%zz":                                  "bad_query",
		"?execution_id=" + rowMine + ";kind=result":          "bad_query",
		"?execution_id=" + rowMine + "&after=1":              "bad_query",
		"?execution_id=" + rowMine + "&kind=lease.acquired":  "kind_not_allowed",
		"?execution_id=" + rowMine + "&kind=execution.error": "kind_not_allowed",
	} {
		rec := f.get("/v1/events" + target)
		assert.Equal(t, 400, rec.Code, target)
		assert.Equal(t, code, errorOf(rec), target)
	}
	for _, id := range []string{rowOther, rowAdmin, rowAbsent, "x"} {
		rec := f.get("/v1/events?execution_id=" + id)
		assert.Equal(t, 404, rec.Code, id)
		assert.Equal(t, "execution_not_found", errorOf(rec), id)
	}
	resume := func(values ...string) int {
		r := f.request("/v1/events?execution_id=" + rowMine)
		r.Header["Last-Event-Id"] = values
		rec := httptest.NewRecorder()
		f.m.CallerGateway().ServeHTTP(rec, r)
		return rec.Code
	}
	for _, v := range [][]string{{""}, {"-1"}, {"x"}, {"1", "2"}} {
		assert.Equal(t, 400, resume(v...), "%q", v)
	}
	assert.Empty(t, f.asked)
	assert.Equal(t, 200, resume("7"))
	require.Len(t, f.asked, 1)
	assert.Equal(t, http.Header{"Last-Event-Id": {"7"}}, f.asked[0].Header)
	assert.Equal(t, url.Values{"execution_id": {rowMine}, "kind": callerEventKinds}, f.asked[0].URL.Query())
}

// What the engine writes is filtered here, however it is cut up and whatever it was asked for.
func TestCallerStream_Frames(t *testing.T) {
	var written string
	var size int
	f := newGatewayFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Engine", secretMail)
		w.WriteHeader(200)
		for part := range slices.Chunk([]byte(written), size) {
			w.Write(part)
			w.(http.Flusher).Flush()
		}
	})
	written = "id: 1\nevent: execution.running\ndata: {\"pid\":\"" + secretMail + "\"}\n\n" +
		"event: stream_event\ndata: {\r\"a\": \"b: c\"}\n\nevent: result\ndata: {\"cut\n\n: keepalive\n\n: " + secretMail + "\n\ndata: \"" + secretMail + "\"\n\n" +
		"id: 2\nevent: execution.terminal\nretry: " + secretMail + "\ndata: {\"turn_id\":\"t\",\"reason\":\"error\",\"detail\":\"" + secretMail + "\"}\n\n" +
		"id: 3\nevent: result\ndata: cut"
	for _, size = range []int{1, 7, len(written)} {
		rec := f.get("/v1/events?execution_id=" + rowMine)
		assert.Equal(t, "event: stream_event\ndata: {\"a\":\"b: c\"}\n\n: keepalive\n\nid: 2\nevent: execution.terminal\ndata: {\"reason\":\"error\",\"turn_id\":\"t\"}\n\n",
			rec.Body.String())
		assert.Equal(t, "text/event-stream", rec.Header().Get("Content-Type"))
		assert.Empty(t, rec.Header().Get("X-Engine"))
		assert.True(t, rec.Flushed)
	}
}

func TestCallerStream_EngineError(t *testing.T) {
	var answer http.HandlerFunc
	f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) { answer(w, r) })
	for _, tc := range []struct {
		answer http.HandlerFunc
		status int
		code   string
	}{
		{answerWith(500, `{"error":"`+secretMail+`","code":"bus_down"}`), 500, "bus_down"},
		{answerWith(500, secretMail), 500, "engine_error"},
		{func(http.ResponseWriter, *http.Request) { panic(secretMail) }, 500, "engine_error"},
		{func(http.ResponseWriter, *http.Request) {}, 502, "engine_error"},
	} {
		answer = tc.answer
		rec := f.get("/v1/events?execution_id=" + rowMine)
		assert.Equal(t, tc.status, rec.Code)
		assert.JSONEq(t, `{"error":"`+tc.code+`","code":"`+tc.code+`"}`, rec.Body.String())
	}
	assert.NotContains(t, f.logs.String(), secretMail)
}

// What the engine writes after a revocation goes nowhere, even where the connection cannot be interrupted, as it cannot here.
func TestCallerStream_NothingAfterRevoke(t *testing.T) {
	var f *gatewayFixture
	f = newGatewayFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(200)
		f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "")
		_, err := w.Write([]byte("event: result\ndata: 1\n\n"))
		assert.Error(t, err)
	})
	rec := f.get("/v1/events?execution_id=" + rowMine)
	assert.Equal(t, 200, rec.Code)
	assert.Empty(t, rec.Body.String())
}

// HEAD has no body to stream into, and the connection would wait for it to end.
func TestCallerStream_Head(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, ""))
	r := f.request("/v1/events?execution_id=" + rowMine)
	r.Method = "HEAD"
	rec := httptest.NewRecorder()
	f.m.CallerGateway().ServeHTTP(rec, r)
	assert.Equal(t, 403, rec.Code)
	assert.Empty(t, f.asked)
}

// Go reads a request's body before it sends an answer, without a deadline: one that never comes would hold a stream where a
// revocation does not reach it.
func TestCallerStream_Body(t *testing.T) {
	f, _ := openStreams(t)
	srv := serveCaller(t, f.m)
	for _, tc := range []struct{ method, body, status string }{
		{"GET", "Content-Length: 5\r\n\r\nab", "400 Bad Request"},
		{"GET", "Content-Length: 2\r\n\r\nab", "400 Bad Request"}, // all of it
		{"GET", "Transfer-Encoding: chunked\r\n\r\n5\r\nab", "400 Bad Request"},
		{"HEAD", "Content-Length: 5\r\n\r\nab", "403 Forbidden"},
	} {
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		require.NoError(t, err)
		defer conn.Close()
		require.NoError(t, conn.SetDeadline(time.Now().Add(10*time.Second)))
		_, err = io.WriteString(conn, tc.method+" "+RoutePrefix+"/v1/events?execution_id="+rowMine+" HTTP/1.1\r\nHost: x\r\nX-Test-Caller: "+f.id+"\r\n"+tc.body)
		require.NoError(t, err)
		answer, err := io.ReadAll(conn)
		assert.NoError(t, err, "%v is answered and closed at once", tc)
		assert.Contains(t, string(answer), tc.status)
	}
}

// The daemon's shutdown waits for open requests, so the streams end with the module.
func TestCallerStream_Stop(t *testing.T) {
	f, open := openStreams(t)
	status, body, _ := open(f.id)
	require.Equal(t, 200, status)
	require.NoError(t, f.m.Stop(context.Background()))
	_, err := body.ReadByte()
	assert.Error(t, err)
	assert.NotErrorIs(t, err, context.DeadlineExceeded, "the daemon ended it")
	f.m.sys.store = nil // it is not asked any more
	status, body, _ = open(f.id)
	assert.Equal(t, 503, status, "none opens after that")
	line, _ := body.ReadString('\n')
	assert.Contains(t, line, "nex_unavailable")
}

// heldRows is a store that answers nothing before the context ends.
type heldRows struct {
	rowsByID
	asked chan struct{}
}

func (s heldRows) Get(ctx context.Context, _ string) (store.Execution, error) {
	s.asked <- struct{}{}
	<-ctx.Done()
	return store.Execution{}, ctx.Err()
}

// One whose owner is still being looked for ends too.
func TestCallerStream_EndsWhileLooking(t *testing.T) {
	for _, tc := range []struct {
		code string
		end  func(f *gatewayFixture)
	}{
		{"nex_unavailable", func(f *gatewayFixture) { require.NoError(t, f.m.Stop(context.Background())) }},
		{"unauthorized", func(f *gatewayFixture) { f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "") }},
	} {
		f := newGatewayFixture(t, answerWith(200, ""))
		rows := heldRows{asked: make(chan struct{}, 1)}
		f.m.sys.store, f.m.callerEngineWait = rows, time.Minute
		out := asker(f.m)(f.id, "/v1/events?execution_id="+rowMine)
		<-rows.asked
		tc.end(f)
		assert.Equal(t, tc.code, errorOf(answerOf(t, out)))
		assert.Empty(t, f.asked)
	}
}

// openStreams is a gateway whose engine holds every stream until its context ends.
func openStreams(t *testing.T) (f *gatewayFixture, open func(callerID string) (status int, body *bufio.Reader, hangUp func())) {
	f = newGatewayFixture(t, nil)
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	srv := serveCaller(t, f.m)
	return f, func(callerID string) (int, *bufio.Reader, func()) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		t.Cleanup(cancel)
		req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+RoutePrefix+"/v1/events?execution_id="+rowMine, nil)
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", callerID)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		t.Cleanup(func() { resp.Body.Close() })
		return resp.StatusCode, bufio.NewReader(resp.Body), func() { resp.Body.Close() }
	}
}

// serveCaller is the gateway on a real connection, for the caller each request names.
func serveCaller(t *testing.T, m *Module) *httptest.Server {
	gateway := m.CallerGateway()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gateway.ServeHTTP(w, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: r.Header.Get("X-Test-Caller")})))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestCallerStream_Limit(t *testing.T) {
	f, open := openStreams(t)
	other, _ := f.create(t, "other")
	f.m.sys.store = anyones{f.m.opts.Config.HostID}
	var hangUp func()
	for range callerMaxStreams {
		status, _, h := open(f.id)
		require.Equal(t, 200, status)
		hangUp = h
	}
	status, body, _ := open(f.id)
	assert.Equal(t, 429, status)
	line, _ := body.ReadString('\n')
	assert.Contains(t, line, "too_many_streams")
	status, _, _ = open(other)
	assert.Equal(t, 200, status, "another caller has its own")
	hangUp()
	waitFor(t, "the closed stream to be let go", func() bool { status, _, _ := open(f.id); return status == 200 })
}

func TestCallerStream_RevokeCloses(t *testing.T) {
	f, open := openStreams(t)
	status, body, _ := open(f.id)
	require.Equal(t, 200, status)
	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code)
	_, err := body.ReadByte()
	assert.Error(t, err)
	assert.NotErrorIs(t, err, context.DeadlineExceeded, "the daemon ended it")
	status, _, _ = open(f.id)
	assert.Equal(t, 401, status, "one that was past the token check when the token was revoked")
}

// A client that does not read keeps the engine in a write; a revocation ends that too.
func TestCallerStream_RevokeUnblocksWrite(t *testing.T) {
	f, open := openStreams(t)
	ended := make(chan struct{})
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		defer close(ended)
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		frame := []byte("event: result\ndata: \"" + strings.Repeat("x", 1<<20) + "\"\n\n")
		for {
			if _, err := w.Write(frame); err != nil {
				return
			}
		}
	})
	status, _, _ := open(f.id)
	require.Equal(t, 200, status)
	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code)
	select {
	case <-ended:
	case <-time.After(10 * time.Second): // before the client gives up by itself, which would end the write too
		t.Error("still writing")
	}
}

// Against the real engine: from the start, live, and joined in the middle of an answer.
func TestCallerStream_RealEngine(t *testing.T) {
	gates := t.TempDir()
	wait := func(name string) string {
		return "until [ -e '" + filepath.Join(gates, name) + "' ]; do sleep 0.05; done\n"
	}
	f := newMountFixtureWith(t, func(cfg *pdxconfig.Config) {
		cfg.Nex.ClaudeBin = writeScript(t, t.TempDir(), "claude", `#!/bin/sh
head -n 1 >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-fake","capabilities":[]}'
`+wait("start")+`
echo '{"type":"stream_event","session_id":"sess-fake","event":{"type":"message_start","message":{"id":"m1"}}}'
echo '{"type":"stream_event","session_id":"sess-fake","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
echo '{"type":"stream_event","session_id":"sess-fake","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}}'
`+wait("finish")+`
echo '{"type":"assistant","session_id":"sess-fake","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"hi"}]}}'
exit 3
`)
	})
	open := func(name string) { require.NoError(t, os.WriteFile(filepath.Join(gates, name), nil, 0o600)) }
	c, _, err := f.m.callers.Create(callerdb.Spec{Name: "chat", Dir: t.TempDir(), Models: []string{"haiku"}, Efforts: []string{"low"}, MaxRunning: 1,
		MaxTurnsPerHour: 1, MaxTurnSeconds: 60})
	require.NoError(t, err)
	r := httptest.NewRequest("POST", "/v1/executions", strings.NewReader(`{"provider":"claude","brief":"say hi","sandbox_profile":"trusted",
		"mounts":[{"path":"`+f.root+`","role":"cwd","writable":true}]}`))
	rec := httptest.NewRecorder()
	f.m.sys.handler.ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: c.ID})))
	id, _ := fieldsOf(t, rec.Body.Bytes())["id"].(string)
	require.NotEmpty(t, id, rec.Body.String())

	srv := serveCaller(t, f.m)
	var terminals []string // the data of each execution.terminal a stream gave
	// connect opens a stream; until reads on to the first event of a kind and returns the kinds seen since it was opened.
	connect := func() (until func(kind string) []string) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		t.Cleanup(cancel)
		req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+RoutePrefix+"/v1/events?execution_id="+id, nil)
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", c.ID)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		t.Cleanup(func() { resp.Body.Close() })
		require.Equal(t, 200, resp.StatusCode)
		lines, seen := bufio.NewScanner(resp.Body), []string{}
		streamed := "" // the last line
		return func(kind string) []string {
			// to the end of the frame, for its data
			for !(slices.Contains(seen, kind) && streamed == "") && lines.Scan() {
				streamed = lines.Text()
				if k, ok := strings.CutPrefix(streamed, "event: "); ok {
					seen = append(seen, k)
				}
				if data, ok := strings.CutPrefix(streamed, "data: "); ok && seen[len(seen)-1] == "execution.terminal" {
					terminals = append(terminals, data)
					assert.ElementsMatch(t, []string{"turn_id", "reason", "state"}, slices.Collect(maps.Keys(fieldsOf(t, []byte(data)))))
				}
			}
			require.Contains(t, seen, kind)
			require.Empty(t, streamed, "a whole frame")
			return seen
		}
	}
	live := connect()
	open("start")
	live("stream_event")
	var middle func(string) []string
	waitFor(t, "an answer to join in the middle of", func() bool {
		rec := httptest.NewRecorder()
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		r := httptest.NewRequest("GET", RoutePrefix+"/v1/events?kind=stream_snapshot&execution_id="+id, nil)
		f.m.CallerGateway().ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(ctx, nexcallers.Principal{ID: c.ID})))
		return strings.Contains(rec.Body.String(), "event: stream_snapshot")
	})
	middle = connect()
	assert.Equal(t, "stream_snapshot", middle("stream_snapshot")[0])
	open("finish")
	// a replay only once it is in the store; the engine's own has a detail, so the streams are given less
	waitFor(t, "the engine's terminal event", func() bool {
		return slices.ContainsFunc(f.events(t, id), func(e eventView) bool {
			return e.Kind == "execution.terminal" && strings.Contains(string(e.Payload), `"detail"`)
		})
	})
	for name, until := range map[string]func(string) []string{"live": live, "middle": middle, "replay": connect()} {
		seen := until("execution.terminal")
		assert.Subset(t, callerEventKinds, seen, name)
		assert.Contains(t, seen, "assistant", name)
	}
	require.Len(t, terminals, 3)
	assert.Equal(t, []string{terminals[0], terminals[0]}, terminals[1:])
}
