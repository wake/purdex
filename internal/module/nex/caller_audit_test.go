package nex

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

func TestAudit_Refusals(t *testing.T) {
	f := newGatewayFixture(t, answerWith(500, `{"error":"`+secretMail+`","code":"bus_down"}`))
	release := holdAudits(t, f.m)                                                               // as if the database were busy
	f.m.CallerGateway().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil)) // nobody's
	for _, target := range []string{"/v1/executions", "/v1/executions/" + rowOther, "/v1/executions/" + rowMine + "/events?other=x",
		"/v1/capabilities", "/v1/events", "/v1/host", "/v1/executions/" + rowMine} {
		f.get(target)
	}
	f.m.sys.handler = answerWith(200, `{"id":"`+rowMine+`"}`)
	require.Equal(t, 200, f.get("/v1/executions/"+rowMine).Code, "and this one is not written down")
	release()
	auditsWritten(f.m) // the revocation is written at once, and the refusals when their turn comes
	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code)
	require.Equal(t, 200, f.do(adminCtx, "DELETE", "/api/nex-callers/"+f.id, "").Code) // revoked before: nothing was done

	assert.Equal(t, []string{
		"chat caller_create 201 ", "chat list 500 bus_down", "chat get 404 execution_not_found", "chat events 400 bad_query",
		"chat capabilities 500 bus_down", "chat stream 400 execution_id_required", "chat other 403 caller_forbidden", "chat get 500 bus_down " + rowMine,
		"chat caller_revoke 200 ",
	}, auditLines(t, f.m, f.id))
	assert.Equal(t, []string{" other 403 caller_forbidden"}, auditLines(t, f.m, ""))
}

func auditPath(m *Module) string { return filepath.Join(m.callersDataDir, callersDBFile) }

func auditLines(t *testing.T, m *Module, callerID string) (lines []string) {
	auditsWritten(m)
	db, err := sql.Open("sqlite", auditPath(m))
	require.NoError(t, err)
	defer db.Close()
	rows, err := db.Query(`SELECT caller_name || ' ' || action || ' ' || status || ' ' || code || IIF(execution_id = '', '', ' ' || execution_id) FROM audit WHERE caller_id = ? ORDER BY id`, callerID)
	require.NoError(t, err)
	defer rows.Close()
	for rows.Next() {
		var l string
		require.NoError(t, rows.Scan(&l))
		lines = append(lines, l)
	}
	require.NoError(t, rows.Err())
	return lines
}

// Nothing a caller or the engine says gets into the audit or the log.
func TestAudit_NoContent(t *testing.T) {
	const mark = "zq-marker-zq"
	f := newGatewayFixture(t, answerWith(500, `{"error":"`+mark+`","code":"`+mark+`"}`))
	gateway := f.m.CallerGateway()
	for _, method := range []string{"GET", "POST", mark} {
		for _, target := range []string{"/" + mark, "/v1/executions/" + mark, "/v1/executions?" + mark + "=" + mark, "/v1/executions/" + rowMine,
			"/v1/events?execution_id=" + mark, "/v1/events?execution_id=" + rowMine + "&kind=" + mark, "/v1/capabilities"} {
			r := httptest.NewRequest(method, RoutePrefix+target, strings.NewReader(mark))
			r.Header = http.Header{"Authorization": {"Bearer " + mark}, "Last-Event-Id": {mark}, url.QueryEscape(mark): {mark}}
			ctx := nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: f.id, Name: "chat"})
			gateway.ServeHTTP(httptest.NewRecorder(), r.WithContext(ctx))
		}
	}
	assert.Len(t, auditLines(t, f.m, f.id), 1+3*7, "each was refused and written down")
	assert.NotContains(t, f.logs.String(), mark)
	files, err := filepath.Glob(auditPath(f.m) + "*")
	require.NoError(t, err)
	require.NotEmpty(t, files)
	for _, name := range files {
		b, err := os.ReadFile(name)
		require.NoError(t, err)
		assert.NotContains(t, string(b), mark, name)
	}
}

// holdAudits keeps the background writer from writing until release is called, or the test is over.
func holdAudits(t *testing.T, m *Module) (release func()) {
	held, gate := make(chan struct{}), make(chan struct{})
	m.auditing.queue <- func() { close(held); <-gate }
	<-held
	release = sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	return release
}

// auditsWritten waits for what is queued.
func auditsWritten(m *Module) {
	done := make(chan struct{})
	m.auditing.queue <- func() { close(done) }
	<-done
}

// While somebody has the database, neither a refusal nor the next request on its connection waits, and no more than the queue holds
// is kept.
func TestAudit_NoDelay(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	srv := serveCaller(t, f.m)
	holdAudits(t, f.m)
	db, err := sql.Open("sqlite", "file:"+auditPath(f.m)+"?_txlock=immediate")
	require.NoError(t, err)
	defer db.Close()
	tx, err := db.Begin()
	require.NoError(t, err)
	defer tx.Rollback()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second) // the store waits for 5: no time for four that do
	defer cancel()
	for i := range auditQueue + 5 {
		req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+"/x", nil)
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", f.id)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err, "request %d", i)
		_, err = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		require.NoError(t, err, "request %d", i)
		require.Equal(t, 403, resp.StatusCode)
	}
	assert.Contains(t, f.logs.String(), "not audited")
}

// What is queued when the daemon stops is written.
func TestAudit_Close(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	held := make(chan struct{})
	f.m.auditing.queue <- func() { close(held); <-f.m.auditing.stop } // nothing is written before the daemon stops
	<-held
	for range auditQueue - 4 { // a writer that stops at once takes some of the queue by chance, and not all of these
		f.m.auditing.queue <- func() {}
	}
	f.get("/x")
	require.NoError(t, f.m.Close())
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	defer db.Close()
	var n int
	require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM audit WHERE action = 'other'`).Scan(&n))
	assert.Equal(t, 1, n)
	f.get("/x") // one that outlived the server's shutdown does no harm
}

// Without an engine the callers are still known, and told 503.
func TestAudit_NoEngine(t *testing.T) {
	f := newCallersFixture(t, errors.New("boom"))
	id, _ := f.create(t, "chat")
	svc, ok := f.m.core.Registry.Get(CallerGatewayKey)
	require.True(t, ok)
	r := httptest.NewRequest("GET", RoutePrefix+"/v1/executions", nil)
	rec := httptest.NewRecorder()
	svc.(http.Handler).ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: id, Name: "chat"})))
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "nex_unavailable", errorOf(rec))
	assert.Equal(t, []string{"chat caller_create 201 ", "chat other 503 nex_unavailable"}, auditLines(t, f.m, id))
}

// A refusal has the time it was refused at, whenever the writer comes to it.
func TestAudit_At(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	gate := make(chan struct{})
	f.m.auditing.queue <- func() { <-gate }
	f.get("/x")
	refused := time.Now().UnixMilli()
	for time.Now().UnixMilli() <= refused {
	}
	close(gate)
	auditsWritten(f.m)
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	defer db.Close()
	var at int64
	require.NoError(t, db.QueryRow(`SELECT at FROM audit WHERE action = 'other'`).Scan(&at))
	assert.LessOrEqual(t, at, refused)
}

// lateFlush is a client that takes its answer in the next millisecond.
type lateFlush struct {
	*httptest.ResponseRecorder
	from int64
}

func (w *lateFlush) Flush() {
	for w.from = time.Now().UnixMilli(); time.Now().UnixMilli() <= w.from; {
	}
}

// Nor does it have the time the client took the answer.
func TestAudit_AtRefusal(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	w := &lateFlush{ResponseRecorder: httptest.NewRecorder()}
	f.m.CallerGateway().ServeHTTP(w, f.request("/x"))
	require.NotZero(t, w.from)
	auditsWritten(f.m)
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	defer db.Close()
	var at int64
	require.NoError(t, db.QueryRow(`SELECT at FROM audit WHERE action = 'other'`).Scan(&at))
	assert.LessOrEqual(t, at, w.from)
}

// An audit that cannot be written changes no answer.
func TestAudit_Unwritable(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	require.NoError(t, f.m.callers.Close())
	rec := f.get("/v1/host")
	assert.Equal(t, 403, rec.Code)
	assert.Equal(t, "caller_forbidden", errorOf(rec))
	auditsWritten(f.m)
	assert.Contains(t, f.logs.String(), "auditing other, answered 403")
}
