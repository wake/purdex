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
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

func TestAudit_Refusals(t *testing.T) {
	f := newGatewayFixture(t, answerWith(500, `{"error":"`+secretMail+`","code":"bus_down"}`))
	f.m.CallerGateway().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil)) // nobody's
	for _, target := range []string{"/v1/executions", "/v1/executions/" + rowOther, "/v1/executions/" + rowMine + "/events?other=x",
		"/v1/capabilities", "/v1/events", "/v1/host", "/v1/executions/" + rowMine} {
		f.get(target)
	}
	f.m.sys.handler = answerWith(200, `{"id":"`+rowMine+`"}`)
	require.Equal(t, 200, f.get("/v1/executions/"+rowMine).Code, "and this one is not written down")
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

// The answer does not wait for the audit, which waits for whoever has the database.
func TestAudit_NoDelay(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	srv := serveCaller(t, f.m)
	db, err := sql.Open("sqlite", "file:"+auditPath(f.m)+"?_txlock=immediate")
	require.NoError(t, err)
	defer db.Close()
	tx, err := db.Begin()
	require.NoError(t, err)
	defer tx.Rollback()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+"/x", nil)
	require.NoError(t, err)
	req.Header.Set("X-Test-Caller", f.id)
	resp, err := srv.Client().Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	assert.Equal(t, 403, resp.StatusCode)
	body, err := io.ReadAll(resp.Body)
	assert.NoError(t, err, "all of it")
	assert.JSONEq(t, `{"error":"caller_forbidden","code":"caller_forbidden"}`, string(body))

	// as many as may wait for the database do, and the next is let go
	for range cap(f.m.auditing) - 1 {
		f.m.auditing <- struct{}{}
	}
	done := make(chan struct{})
	go func() { f.get("/x"); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Error("one too many waits")
	}
	assert.Contains(t, f.logs.String(), "not audited")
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

// An audit that cannot be written changes no answer.
func TestAudit_Unwritable(t *testing.T) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	require.NoError(t, f.m.callers.Close())
	rec := f.get("/v1/host")
	assert.Equal(t, 403, rec.Code)
	assert.Equal(t, "caller_forbidden", errorOf(rec))
	assert.Contains(t, f.logs.String(), "auditing a refused other")
}
