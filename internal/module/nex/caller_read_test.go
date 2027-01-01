package nex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/nexcallers"
)

const (
	rowMine   = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	rowOther  = "01ARZ3NDEKTSV4RRFFQ69G5FAW"
	rowAdmin  = "01ARZ3NDEKTSV4RRFFQ69G5FAX"
	rowAbsent = "01ARZ3NDEKTSV4RRFFQ69G5FAY"
	otherID   = "nc_bbbbbbbbbbbb"
	// Made up. Nothing a caller is sent may contain it.
	secretMail = "someone@example.invalid"
)

// rowsByID is the engine's store as owned reads it.
type rowsByID map[string]string // id → principal

func (s rowsByID) Get(_ context.Context, id string) (store.Execution, error) {
	if p, ok := s[id]; ok {
		return store.Execution{ID: id, PrincipalID: p}, nil
	}
	return store.Execution{}, store.ErrNotFound
}

func (rowsByID) List(context.Context, store.ListOptions) (store.ListPage, error) {
	return store.ListPage{}, errors.New("not used")
}

type countingStore struct {
	rowsByID
	gets *atomic.Int32
}

func (s countingStore) Get(ctx context.Context, id string) (store.Execution, error) {
	s.gets.Add(1)
	return s.rowsByID.Get(ctx, id)
}

// anyones is a store in which every execution is the one's who asks.
type anyones struct{ host string }

func (s anyones) Get(ctx context.Context, id string) (store.Execution, error) {
	p, _ := nexcallers.PrincipalFrom(ctx)
	return store.Execution{ID: id, PrincipalID: callerPrincipal(s.host, p.ID)}, nil
}

func (anyones) List(context.Context, store.ListOptions) (store.ListPage, error) {
	return store.ListPage{}, errors.New("not used")
}

type brokenStore struct{ rowsByID }

func (brokenStore) Get(context.Context, string) (store.Execution, error) {
	return store.Execution{}, errors.New("disk " + secretMail)
}

// gatewayFixture is the callers' gateway over an engine that answers what the test says and keeps what it was asked.
type gatewayFixture struct {
	*callersFixture
	id, self string
	asked    []*http.Request
}

func newGatewayFixture(t *testing.T, answer http.HandlerFunc) *gatewayFixture {
	f := &gatewayFixture{callersFixture: newCallersFixture(t, nil)}
	f.id, _ = f.create(t, "chat")
	host := f.m.opts.Config.HostID
	f.self = callerPrincipal(host, f.id)
	f.m.sys.store = rowsByID{rowMine: f.self, rowOther: callerPrincipal(host, otherID), rowAdmin: "pdx:" + host + "/tab-1"}
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.asked = append(f.asked, r)
		answer(w, r)
	})
	return f
}

func (f *gatewayFixture) request(target string) *http.Request {
	r := httptest.NewRequest("GET", RoutePrefix+target, nil)
	r.Header.Set("Authorization", "Bearer x")
	r.Header.Set(ClientHeader, "tab-1")
	return r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: f.id, Name: "chat"}))
}

func (f *gatewayFixture) get(target string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.m.CallerGateway().ServeHTTP(rec, f.request(target))
	return rec
}

func answerWith(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		w.Write([]byte(body))
	}
}

func fieldsOf(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var got map[string]any
	require.NoError(t, json.Unmarshal(raw, &got), "%s", raw)
	return got
}

func TestCallerRead_NotMine(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{"items":[]}`))
	for _, tail := range []string{"", "/events"} {
		var want string
		for _, id := range []string{rowAbsent, rowOther, rowAdmin, "x", strings.ToLower(rowMine), rowMine + "0", "..%2f" + rowMine} {
			raw, err := httputil.DumpResponse(f.get("/v1/executions/"+id+tail).Result(), true)
			require.NoError(t, err)
			if want == "" {
				want = string(raw)
				assert.Contains(t, want, "404 Not Found")
				assert.Contains(t, want, "execution_not_found")
			}
			assert.Equal(t, want, string(raw), "%s%s", id, tail)
		}
		assert.Empty(t, f.asked)
		assert.Equal(t, 200, f.get("/v1/executions/"+rowMine+tail).Code)
		f.asked = nil
	}
	f.m.sys.store = brokenStore{}
	rec := f.get("/v1/executions/" + rowMine)
	assert.Equal(t, 503, rec.Code)
	assert.NotContains(t, rec.Body.String()+f.logs.String(), secretMail)
	assert.Contains(t, f.logs.String(), f.id)
}

// What reaches the engine is built here: no header of the caller's, and its own context.
func TestCallerRead_EngineRequest(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{}`))
	require.Equal(t, 200, f.get("/v1/executions/"+rowMine).Code)
	require.Len(t, f.asked, 1)
	r := f.asked[0]
	assert.Equal(t, "/v1/executions/"+rowMine, r.URL.Path)
	assert.Empty(t, r.Header)
	p, _ := nexcallers.PrincipalFrom(r.Context())
	assert.Equal(t, f.id, p.ID)
}

func engineRow(id, principal string) string {
	return `{"id":"` + id + `","state":"idle","cwd":"/w","labels":{"k":"<v>"},"turn_count":2,"account_id":"` + secretMail + `","transcript_path":"/t",
		"pid":7,"reject_reason":"` + secretMail + `","session_id":"s","origin":"o","observers":1,"pending_permission":null,"added_later":"` + secretMail + `",
		"principal_id":"` + principal + `","lease":{"principal_id":"` + principal + `","expires_at":9,"added_later":1}}`
}

func TestCallerRow_FieldList(t *testing.T) {
	var body string
	f := newGatewayFixture(t, func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(body)) })
	want := func(mine bool) map[string]any {
		return map[string]any{"id": rowMine, "state": "idle", "cwd": "/w", "labels": map[string]any{"k": "<v>"}, "turn_count": 2.0,
			"lease": map[string]any{"expires_at": 9.0, "mine": mine}}
	}
	body = engineRow(rowMine, f.self)
	assert.Equal(t, want(true), fieldsOf(t, f.get("/v1/executions/"+rowMine).Body.Bytes()))
	body = strings.Replace(body, `"lease":{"principal_id":"`+f.self, `"lease":{"principal_id":"pdx:h/tab-1`, 1)
	assert.Equal(t, want(false), fieldsOf(t, f.get("/v1/executions/"+rowMine).Body.Bytes()), "the App holds the lease")
	body = `{"items":[` + engineRow(rowMine, f.self) + `],"next_cursor":"","added_later":"` + secretMail + `"}`
	assert.Equal(t, map[string]any{"items": []any{want(true)}, "next_cursor": ""}, fieldsOf(t, f.get("/v1/executions").Body.Bytes()))
}

func TestCallerList_ForgedLabel(t *testing.T) {
	var self string
	f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("cursor") {
		case "":
			w.Write([]byte(`{"items":[` + engineRow(rowMine, self) + `,` + engineRow(rowAdmin, "pdx:h/tab-1") + `],"next_cursor":"` + rowAdmin + `"}`))
		case rowAdmin:
			w.Write([]byte(`{"items":[` + engineRow(rowOther, "pdx:h/tab-1") + `],"next_cursor":"` + rowOther + `"}`))
		default:
			w.Write([]byte(`{"items":[],"next_cursor":""}`))
		}
	})
	self = f.self
	var pages []any
	for next := ""; ; {
		rec := f.get("/v1/executions?state=idle&limit=2&include_archived=true&label.msg=a%26b&cursor=" + next)
		require.Equal(t, 200, rec.Code)
		page := fieldsOf(t, rec.Body.Bytes())
		pages = append(pages, len(page["items"].([]any)))
		if next = page["next_cursor"].(string); next == "" {
			break
		}
	}
	assert.Equal(t, []any{1, 0, 0}, pages, "a page that is emptied still leads to the next")
	assert.Equal(t, url.Values{"state": {"idle"}, "limit": {"2"}, "include_archived": {"true"}, "label.msg": {"a&b"}, "cursor": {""},
		"label.pdx.caller": {f.id}}, f.asked[0].URL.Query())
}

func TestCallerRead_Query(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{"items":[],"next_cursor":0}`))
	var manyLabels string
	for i := range store.MaxLabelCount - 1 { // and the one the gateway adds
		manyLabels += fmt.Sprintf("label.k%d=v&", i)
	}
	for _, target := range []string{"/v1/executions?label.pdx.caller=" + otherID, "/v1/executions?session_id=x", "/v1/executions?pdx=retry",
		"/v1/executions?limit=1&limit=2", "/v1/executions?cursor=%zz", "/v1/executions?limit=1;state=idle", "/v1/executions?State=idle",
		"/v1/executions/" + rowMine + "?x=1", "/v1/executions/" + rowMine + "/events?execution_id=" + rowOther,
		"/v1/executions/" + rowMine + "/events?after=1&after=2", "/v1/capabilities?x=1", "/v1/executions?label.more=1&" + manyLabels} {
		rec := f.get(target)
		assert.Equal(t, 400, rec.Code, target)
		assert.Equal(t, "bad_query", errorOf(rec), target)
	}
	assert.Empty(t, f.asked)
	assert.Equal(t, 200, f.get("/v1/executions?limit=1&cursor=&state=idle&include_archived=true&"+strings.TrimSuffix(manyLabels, "&")).Code)
}

func TestCallerEvents_Kinds(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, `{"items":[{"seq":1,"kind":"assistant","payload":{"detail":"<"}},
		{"seq":2,"kind":"execution.terminal","payload":{"turn_id":"t","reason":"error","state":"failed","detail":"`+secretMail+`","added_later":1}},
		{"seq":3,"kind":"execution.terminal","payload":"`+secretMail+`"},
		{"seq":4,"kind":"execution.running","payload":"`+secretMail+`"}, {"seq":5,"payload":"`+secretMail+`"}],"next_cursor":1,"added_later":1}`))
	events := "/v1/executions/" + rowMine + "/events"
	rec := f.get(events + "?after=3&limit=4")
	assert.JSONEq(t, `{"items":[{"seq":1,"kind":"assistant","payload":{"detail":"<"}},
		{"seq":2,"kind":"execution.terminal","payload":{"turn_id":"t","reason":"error","state":"failed"}},
		{"seq":3,"kind":"execution.terminal","payload":{}}],"next_cursor":1}`, rec.Body.String())
	assert.Equal(t, url.Values{"after": {"3"}, "limit": {"4"}, "kind": callerEventKinds}, f.asked[0].URL.Query())
	f.get(events + "?kind=assistant&kind=result")
	assert.Equal(t, url.Values{"kind": {"assistant", "result"}}, f.asked[1].URL.Query())
	f.get(events + "?kind=result&kind=assistant&kind=result")
	assert.Equal(t, f.asked[1].URL.Query(), f.asked[2].URL.Query(), "a repeated kind is asked for once")
	// these name who did it, or carry a pid or an error text
	for _, kind := range []string{"execution.delegated", "assistant&kind=system", "", "execution.message_accepted", "execution.terminated",
		"execution.archived", "execution.unarchived", "execution.turn_orphaned", "execution.interrupt_requested"} {
		rec := f.get(events + "?kind=" + kind)
		assert.Equal(t, 400, rec.Code, kind)
		assert.Equal(t, "kind_not_allowed", errorOf(rec), kind)
	}
	assert.Len(t, f.asked, 3)
}

func TestCallerRead_EngineError(t *testing.T) {
	var answer http.HandlerFunc
	f := newGatewayFixture(t, func(w http.ResponseWriter, r *http.Request) { answer(w, r) })
	for _, tc := range []struct {
		name   string
		answer http.HandlerFunc
		status int
		code   string
	}{
		{"a code", answerWith(400, `{"error":"`+secretMail+`","code":"bad_state"}`), 400, "bad_state"},
		{"no code", answerWith(500, `{"error":"`+secretMail+`"}`), 500, "engine_error"},
		{"a code that is not one", answerWith(500, `{"code":"`+secretMail+`"}`), 500, "engine_error"},
		{"not JSON", answerWith(200, secretMail), 502, "engine_error"},
		{"panic after a good answer", func(w http.ResponseWriter, _ *http.Request) {
			w.Write([]byte(engineRow(rowMine, "")))
			panic(secretMail)
		}, 500, "engine_error"},
		{"too large", func(w http.ResponseWriter, _ *http.Request) { w.Write(make([]byte, listBodyLimit+1)) }, 502, "response_too_large"},
	} {
		answer = tc.answer
		for _, target := range []string{"/v1/executions", "/v1/executions/" + rowMine, "/v1/executions/" + rowMine + "/events", "/v1/capabilities"} {
			rec := f.get(target)
			assert.Equal(t, tc.status, rec.Code, "%s %s", tc.name, target)
			assert.JSONEq(t, `{"error":"`+tc.code+`","code":"`+tc.code+`"}`, rec.Body.String(), "%s %s", tc.name, target)
		}
	}
	assert.NotContains(t, f.logs.String(), secretMail)
	assert.Contains(t, f.logs.String(), "panicked")
	for _, body := range []string{`{}`, `{"items":{},"next_cursor":""}`, `{"items":["` + secretMail + `"],"next_cursor":""}`} {
		answer = answerWith(200, body)
		rec := f.get("/v1/executions")
		assert.Equal(t, 502, rec.Code, body)
		assert.NotContains(t, rec.Body.String(), secretMail)
	}
}

// One read at a time gets to the engine, whoever asks, and the others do not wait forever.
func TestCallerRead_OneAtATime(t *testing.T) {
	first, second, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	f := newGatewayFixture(t, nil)
	var calls, gets atomic.Int32
	f.m.sys.store = countingStore{rowsByID{rowMine: f.self}, &gets}
	f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		switch calls.Add(1) {
		case 1:
			close(first)
			<-release
		case 2:
			close(second)
		}
		w.Write([]byte(`{}`))
	})
	gateway := f.m.CallerGateway()
	ask := func(target string) chan int {
		code := make(chan int, 1)
		go func() {
			rec := httptest.NewRecorder()
			r := httptest.NewRequest("GET", RoutePrefix+target, nil)
			gateway.ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: f.id})))
			code <- rec.Code
		}()
		return code
	}
	status := func(code chan int) int {
		select {
		case c := <-code:
			return c
		case <-time.After(20 * time.Second):
			return 0
		}
	}
	f.m.listWait = time.Millisecond
	a := ask("/v1/capabilities")
	<-first
	for _, target := range []string{"/v1/capabilities", "/v1/executions/" + rowMine, "/v1/executions/" + rowMine + "/events"} {
		assert.Equal(t, 503, status(ask(target)), "the slot did not come free in time: %s", target)
	}
	assert.Zero(t, gets.Load(), "finding the owner waits for the slot too")
	f.m.listWait = time.Hour
	b := ask("/v1/capabilities")
	select {
	case <-second:
		t.Error("two reads at once")
	case <-time.After(100 * time.Millisecond): // passes however slow the host is
	}
	close(release)
	assert.Equal(t, 200, status(a))
	assert.Equal(t, 200, status(b), "the slot is free again")
}
