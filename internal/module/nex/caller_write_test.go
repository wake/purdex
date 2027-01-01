package nex

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/nexcallers"
)

// callerWriteCases is a good request for each of the routes of handleWrite, and what the engine answers it.
var callerWriteCases = []struct {
	method, tail, body, answer, want, action string
	stop                                     bool
}{
	{"POST", "/attach", `{"mode":"control"}`, `{"mode":"control","lease_id":"l1","expires_at":5,"holder":"x"}`, `{"mode":"control","lease_id":"l1","expires_at":5}`, "attach", false},
	{"POST", "/attach", `{"mode":"observe"}`, `{"mode":"observe","stream_url":"/s","cursor":7,"state":"idle","pid":1}`, `{"mode":"observe","stream_url":"/s","cursor":7,"state":"idle"}`, "attach", false},
	{"POST", "/attach/renew", `{"lease_id":"l1"}`, `{"mode":"control","lease_id":"l1","expires_at":6,"x":1}`, `{"mode":"control","lease_id":"l1","expires_at":6}`, "attach_renew", false},
	{"DELETE", "/attach", `{"lease_id":"l1"}`, `{"released":true,"x":1}`, `{"released":true}`, "attach_release", false},
	{"POST", "/archive", `{"archived":true,"lease_id":"l1"}`, `{"archived":true,"x":1}`, `{"archived":true}`, "archive", false},
	{"POST", "/interrupt", `{"lease_id":"l1","turn_id":"t1"}`, `{"turn_id":"t1","state":"idle","reason":"interrupted","x":1}`, `{"turn_id":"t1","state":"idle","reason":"interrupted"}`, "interrupt", true},
	{"POST", "/terminate", `{"lease_id":"l1"}`, `{"terminated":true,"x":1}`, `{"terminated":true}`, "terminate", true},
}

func (f *gatewayFixture) writeRequest(method, target, body string) *http.Request {
	r := f.request(target)
	n := httptest.NewRequest(method, RoutePrefix+target, strings.NewReader(body)).WithContext(r.Context())
	n.Header = r.Header
	return n
}

func (f *gatewayFixture) send(method, target, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.m.CallerGateway().ServeHTTP(rec, f.writeRequest(method, target, body))
	return rec
}

// What the engine is asked is made anew, and what it answers is cut down. Each request is one row of the audit.
func TestCallerWrite(t *testing.T) {
	for _, tc := range callerWriteCases {
		t.Run(tc.action+tc.body, func(t *testing.T) {
			var got string
			f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				got = string(b)
				answerWith(200, tc.answer)(w, r)
			})
			rec := f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
			require.Equal(t, 200, rec.Code, rec.Body)
			assert.JSONEq(t, tc.want, rec.Body.String())
			assert.Empty(t, rec.Header().Get("Connection"))
			require.Len(t, f.asked, 1)
			r := f.asked[0]
			assert.Equal(t, tc.method+" /v1/executions/"+rowMine+tc.tail, r.Method+" "+r.URL.String())
			assert.JSONEq(t, tc.body, got)
			assert.Equal(t, http.Header{"Content-Type": {"application/json"}}, r.Header)
			p, _ := nexcallers.PrincipalFrom(r.Context())
			assert.Equal(t, f.id, p.ID)

			f.m.sys.handler = answerWith(409, `{"error":"held by `+secretMail+`","code":"lease_held"}`)
			rec = f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
			assert.Equal(t, 409, rec.Code)
			assert.JSONEq(t, `{"error":"lease_held","code":"lease_held"}`, rec.Body.String())
			f.m.sys.handler = answerWith(200, `"`+secretMail+`"`)
			rec = f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
			assert.Equal(t, 502, rec.Code)
			f.m.sys.handler = http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(secretMail) })
			rec = f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
			assert.Equal(t, 500, rec.Code)
			assert.NotContains(t, rec.Body.String(), secretMail)
			row := "chat " + tc.action
			want := []string{row + " 200  " + rowMine, row + " 409 lease_held " + rowMine, row + " 502 engine_error " + rowMine,
				row + " 500 engine_error " + rowMine}
			if tc.action == "attach_renew" {
				want = want[1:] // it is done all the time
			}
			assert.Equal(t, want, auditLines(t, f.m, f.id)[1:])
		})
	}
}

// Somebody else's execution is answered like one that is not there, and the engine hears of neither.
func TestCallerWrite_NotMine(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	for _, tc := range callerWriteCases {
		absent := f.send(tc.method, "/v1/executions/"+rowAbsent+tc.tail, tc.body)
		assert.Equal(t, 404, absent.Code, tc.action)
		for _, id := range []string{rowOther, rowAdmin, "x"} {
			rec := f.send(tc.method, "/v1/executions/"+id+tc.tail, tc.body)
			assert.Equal(t, absent.Code, rec.Code, "%s %s", tc.action, id)
			assert.Equal(t, absent.Body.String(), rec.Body.String(), "%s %s", tc.action, id)
			assert.Equal(t, absent.Header(), rec.Header(), "%s %s", tc.action, id)
		}
	}
	assert.Empty(t, f.asked)
}

func TestCallerWrite_Fields(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	for _, tc := range []struct{ method, tail, body, code string }{
		{"POST", "/attach", ``, "bad_request"},
		{"POST", "/attach", `{}`, "bad_request"},
		{"POST", "/attach", `{"mode":null}`, "bad_request"},
		{"POST", "/attach", `{"mode":"control","principal":"x"}`, "field_not_allowed"},
		{"POST", "/attach/renew", `{"lease_id":1}`, "bad_request"},
		{"DELETE", "/attach", `{"Lease_id":"l1"}`, "field_not_allowed"},
		{"POST", "/interrupt", `{"turn_id":"t1"}`, "bad_request"},
		{"POST", "/interrupt", `{"lease_id":"l1","turn_id":null}`, "bad_request"},
		{"POST", "/terminate", `{"lease_id":"l1","lease_id":"l2"}`, "field_not_allowed"},
		{"POST", "/archive", `{"lease_id":"l1"}`, "bad_request"},
		{"POST", "/archive", `{"archived":"true"}`, "bad_request"},
		{"POST", "/archive", `{"archived":null}`, "bad_request"},
	} {
		rec := f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
		assert.Equal(t, 400, rec.Code, tc.tail+tc.body)
		assert.Equal(t, tc.code, errorOf(rec), tc.tail+tc.body)
	}
	for _, q := range []string{"?x=1", "?%zz"} {
		rec := f.send("POST", "/v1/executions/"+rowMine+"/terminate"+q, `{"lease_id":"l1"}`)
		assert.Equal(t, 400, rec.Code, q)
		assert.Equal(t, "bad_query", errorOf(rec), q)
	}
	rec := f.send("POST", "/v1/executions/"+rowMine+"/attach", strings.Repeat(" ", callerBodyMax+1))
	assert.Equal(t, 413, rec.Code)
	assert.Equal(t, "close", rec.Header().Get("Connection"))
	assert.Empty(t, f.asked)
	assert.Equal(t, 200, f.send("POST", "/v1/executions/"+rowMine+"/archive", `{"archived":false}`).Code, "without a lease")
}

// A stop does not wait for what is being started, nor for what is being read.
func TestCallerWrite_StopAlways(t *testing.T) {
	gate, reading := make(chan struct{}), make(chan struct{})
	f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			close(reading)
			<-gate
		}
		answerWith(200, `{"items":[]}`)(w, r)
	})
	f.m.listWait, f.m.callerEngineWait = 50*time.Millisecond, 50*time.Millisecond
	gateway := f.m.CallerGateway()
	check := func(why string) {
		for _, tc := range callerWriteCases {
			rec := httptest.NewRecorder()
			gateway.ServeHTTP(rec, f.writeRequest(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body))
			if tc.stop {
				assert.Equal(t, 200, rec.Code, "%s: %s", why, tc.action)
				continue
			}
			assert.Equal(t, 503, rec.Code, "%s: %s", why, tc.action)
			assert.Equal(t, "nex_busy", errorOf(rec), "%s: %s", why, tc.action)
		}
	}
	unlock, err := f.m.lockCaller(context.Background(), f.id)
	require.NoError(t, err)
	check("the lock is held")
	unlock()
	list := make(chan struct{})
	go func() {
		defer close(list)
		gateway.ServeHTTP(httptest.NewRecorder(), f.request("/v1/executions"))
	}()
	<-reading
	check("a list is read")
	close(gate)
	<-list
}

// Somebody has the database: what was asked for is done and answered all the same.
func TestCallerWrite_AuditWaits(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	release := holdAudits(t, f.m)
	for _, tc := range callerWriteCases {
		assert.Equal(t, 200, f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body).Code, tc.action)
	}
	release()
	assert.Len(t, auditLines(t, f.m, f.id), 1+len(callerWriteCases)-1, "the admin's, and all but the renewal")
}

// What the engine does or refuses for a caller is written down 60 times a minute each, and this takes less than two.
func TestCallerWrite_AuditIsLimited(t *testing.T) {
	f := newGatewayFixture(t, nil)
	const sent = 150
	for _, status := range []int{409, 200} { // what was refused first does not hide what is done after it
		f.m.sys.handler = answerWith(status, `{"code":"lease_mismatch"}`)
		for range sent {
			require.Equal(t, status, f.send("POST", "/v1/executions/"+rowMine+"/terminate", `{"lease_id":"l1"}`).Code)
			auditsWritten(f.m)
		}
	}
	lines := strings.Join(auditLines(t, f.m, f.id), "\n")
	for _, row := range []string{"terminate 409 ", "terminate 200 "} {
		n := strings.Count(lines, row)
		assert.GreaterOrEqual(t, n, 60, row)
		assert.Less(t, n, sent, row)
	}
}

// A caller that has as many requests open as it may can still stop.
func TestCallerWrite_StopsAreCountedApart(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	gateway := f.m.CallerGateway()
	serve := func(r *http.Request) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		gateway.ServeHTTP(rec, r)
		return rec
	}
	unlock, err := f.m.lockCaller(context.Background(), f.id)
	require.NoError(t, err)
	in, out := make(chan struct{}), make(chan *httptest.ResponseRecorder, callerMaxRequests)
	for range callerMaxRequests {
		r := f.writeRequest("POST", "/v1/executions/"+rowMine+"/attach", `{"mode":"control"}`)
		r = r.WithContext(watchedCtx{r.Context(), sync.OnceFunc(func() { in <- struct{}{} })})
		go func() { out <- serve(r) }()
	}
	for range callerMaxRequests {
		<-in
	}
	assert.Equal(t, 429, serve(f.request("/v1/capabilities")).Code)
	assert.Equal(t, 429, serve(f.writeRequest("POST", "/v1/executions/"+rowMine+"/archive", `{"archived":true}`)).Code)
	assert.Equal(t, 200, serve(f.writeRequest("POST", "/v1/executions/"+rowMine+"/interrupt", `{"lease_id":"l1"}`)).Code)
	assert.Equal(t, 200, serve(f.writeRequest("POST", "/v1/executions/"+rowMine+"/terminate", `{"lease_id":"l1"}`)).Code)
	unlock()
	for range callerMaxRequests {
		assert.Equal(t, 200, answerOf(t, out).Code)
	}
}

// readRows tells when an execution has been read.
type readRows struct {
	rowsByID
	read *atomic.Bool
}

func (s readRows) Get(ctx context.Context, id string) (store.Execution, error) {
	defer s.read.Store(true)
	return s.rowsByID.Get(ctx, id)
}

// What waits for the caller's lock while the caller is revoked is not done.
func TestCallerWrite_RevokedWhileWaiting(t *testing.T) {
	for _, tc := range callerWriteCases {
		if tc.stop {
			continue
		}
		f := newGatewayFixture(t, answerWith(200, `{}`))
		unlock, err := f.m.lockCaller(context.Background(), f.id)
		require.NoError(t, err)
		var read atomic.Bool
		f.m.sys.store = readRows{f.m.sys.store.(rowsByID), &read}
		waiting, out := make(chan struct{}), make(chan *httptest.ResponseRecorder, 1)
		r := f.writeRequest(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
		tell := sync.OnceFunc(func() { close(waiting) })
		r = r.WithContext(watchedCtx{r.Context(), func() {
			if read.Load() { // what comes after it is the wait for the lock
				tell()
			}
		}})
		go func() {
			rec := httptest.NewRecorder()
			f.m.CallerGateway().ServeHTTP(rec, r)
			out <- rec
		}()
		<-waiting
		_, err = f.m.callers.Revoke(f.id)
		require.NoError(t, err)
		unlock()
		rec := answerOf(t, out)
		assert.Equal(t, 401, rec.Code, tc.action)
		assert.Equal(t, "unauthorized", errorOf(rec))
		assert.Empty(t, f.asked)
	}
}

// What the engine has begun goes on when the client leaves, but not for ever.
func TestCallerWrite_ClientGone(t *testing.T) {
	for _, tc := range callerWriteCases {
		ctx, leave := context.WithCancel(context.Background())
		f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) {
			leave()
			if r.Context().Err() == nil {
				answerWith(200, tc.answer)(w, r)
			}
		})
		r := f.writeRequest(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
		p, _ := nexcallers.PrincipalFrom(r.Context())
		rec := httptest.NewRecorder()
		f.m.CallerGateway().ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(ctx, p)))
		assert.Equal(t, 200, rec.Code, tc.action)
		if tc.action != "attach_renew" {
			assert.Equal(t, "chat "+tc.action+" 200  "+rowMine, auditLines(t, f.m, f.id)[1])
		}

		short := 20 * time.Millisecond
		f.m.engineOpTimeout, f.m.engineInterruptTimeout, f.m.engineTerminateTimeout = short, short, short
		f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
			answerWith(500, `{"error":"x"}`)(w, r)
		})
		rec = f.send(tc.method, "/v1/executions/"+rowMine+tc.tail, tc.body)
		assert.Equal(t, 504, rec.Code, tc.action)
		assert.Equal(t, "engine_timeout", errorOf(rec))
	}
}

// On a real connection: one that carried a whole body is used again, and a body that does not come is not waited for.
func TestCallerWrite_Connection(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{"terminated":true}`))
	srv := serveCaller(t, f.m)
	url := srv.URL + RoutePrefix + "/v1/executions/" + rowMine
	reused := false
	do := func(method, tail string, body io.Reader) *http.Response {
		r, err := http.NewRequest(method, url+tail, body)
		require.NoError(t, err)
		r.Header.Set("X-Test-Caller", f.id)
		r.Header.Set("Expect", "100-continue")
		r = r.WithContext(httptrace.WithClientTrace(r.Context(), &httptrace.ClientTrace{GotConn: func(c httptrace.GotConnInfo) { reused = c.Reused }}))
		resp, err := srv.Client().Do(r)
		require.NoError(t, err)
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp
	}
	for i, body := range []io.Reader{strings.NewReader(`{"lease_id":"l1"}`), io.MultiReader(strings.NewReader(`{"lease_id":"l1"}`)), strings.NewReader(`{"lease_id":"l1"}`)} {
		method, tail := "POST", "/terminate" // the second one's body comes without its length
		if i == 2 {
			method, tail = "DELETE", "/attach"
		}
		assert.Equal(t, 200, do(method, tail, body).StatusCode)
		assert.Equal(t, i > 0, reused)
	}

	f.m.callerWriteWait = 50 * time.Millisecond
	body, end := io.Pipe()
	defer end.Close()
	go func() { _, _ = end.Write([]byte(`{"lease_id"`)) }()
	started := time.Now()
	resp := do("POST", "/terminate", body)
	assert.Less(t, time.Since(started), 10*time.Second)
	assert.Equal(t, 400, resp.StatusCode)
	assert.True(t, resp.Close)
}

// The deadline for the body is over with the body, which net/http sees to: later it would look like the client had left.
func TestCallerBody_DeadlineLifted(t *testing.T) {
	m := &Module{callerWriteWait: 50 * time.Millisecond}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ref := m.callerBody(w, r); ref != nil {
			ref.write(w)
			return
		}
		select {
		case <-r.Context().Done():
			w.WriteHeader(500)
		case <-time.After(300 * time.Millisecond):
		}
	}))
	defer srv.Close()
	resp, err := http.Post(srv.URL, "application/json", strings.NewReader(`{}`))
	require.NoError(t, err)
	resp.Body.Close()
	assert.Equal(t, 200, resp.StatusCode)
}
