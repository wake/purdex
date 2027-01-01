package nex

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"lab.protype.tw/wake/nexen/store"

	pdxconfig "github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// turnRows has every execution in state, and lists rows.
type turnRows struct {
	listedRows
	state store.State
}

func (s *turnRows) Get(ctx context.Context, id string) (store.Execution, error) {
	e, err := s.rowsByID.Get(ctx, id)
	e.State = s.state
	return e, err
}

func turnFixture(t *testing.T, answer http.HandlerFunc) (*gatewayFixture, *turnRows) {
	f := newGatewayFixture(t, answer)
	rows := &turnRows{listedRows{rowsByID: f.m.sys.store.(rowsByID)}, store.StateIdle}
	f.m.sys.store = rows
	f.m.delegateTimeout = 20 * time.Second
	return f, rows
}

func (f *gatewayFixture) turnBody(t *testing.T) string {
	c, err := f.m.callers.Get(f.id)
	require.NoError(t, err)
	return turnBodyOf(c)
}

func turnBodyOf(c callerdb.Caller) string {
	b, _ := json.Marshal(map[string]any{"provider": "claude", "sandbox_profile": "confined", "brief": "hello", "model": c.Models[0], "effort": c.Efforts[0],
		"mounts": []any{map[string]any{"path": c.Dir, "role": "cwd"}}})
	return string(b)
}

const sendBody = `{"lease_id":"l1","text":"hi","client_msg_id":"m1"}`

// turnCases is both routes that start a turn; the body of a create is the fixture's.
var turnCases = []struct{ action, target, body, answer, want, execID string }{
	{"create", "/v1/executions", "", `{"id":"` + rowMine + `","state":"running","effective_profile":"confined","x":1}`,
		`{"id":"` + rowMine + `","state":"running","effective_profile":"confined"}`, ""},
	{"send", "/v1/executions/" + rowMine + "/messages", sendBody, `{"turn_id":"t1","delivery":"delivered","duplicate":true,"turn_state":"running","into_turn_id":"t0"}`,
		`{"turn_id":"t1","delivery":"delivered","duplicate":true,"turn_state":"running"}`, " " + rowMine},
}

// Each request is one row of the audit, whatever comes of it, and one turn.
func TestTurn(t *testing.T) {
	for _, tc := range turnCases {
		t.Run(tc.action, func(t *testing.T) {
			var got string
			f, _ := turnFixture(t, func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				got = string(b)
				answerWith(200, tc.answer)(w, r)
			})
			if tc.body == "" {
				tc.body = f.turnBody(t)
			}
			rec := f.send("POST", tc.target, tc.body)
			require.Equal(t, 200, rec.Code, rec.Body)
			assert.JSONEq(t, tc.want, rec.Body.String())
			require.Len(t, f.asked, 1)
			assert.Equal(t, "POST "+tc.target, f.asked[0].Method+" "+f.asked[0].URL.String())
			assert.Equal(t, http.Header{"Content-Type": {"application/json"}}, f.asked[0].Header)
			p, _ := nexcallers.PrincipalFrom(f.asked[0].Context())
			assert.Equal(t, f.id, p.ID)
			if tc.action == "send" {
				assert.JSONEq(t, tc.body, got)
			} else {
				assert.Equal(t, "purdex://host/"+f.m.opts.Config.HostID+"/caller/"+f.id, fieldsOf(t, []byte(got))["origin"])
				assert.Equal(t, map[string]any{callerLabel: f.id}, fieldsOf(t, []byte(got))["labels"])
			}

			f.m.sys.handler = answerWith(200, `{"id":"`+rowMine+`","state":"rejected","reject_reason":"`+secretMail+`"}`)
			rec = f.send("POST", tc.target, tc.body)
			assert.Equal(t, 200, rec.Code)
			assert.NotContains(t, rec.Body.String(), secretMail)
			f.m.sys.handler = answerWith(409, `{"error":"`+secretMail+`","code":"lease_mismatch"}`)
			rec = f.send("POST", tc.target, tc.body)
			assert.Equal(t, 409, rec.Code)
			assert.JSONEq(t, `{"error":"lease_mismatch","code":"lease_mismatch"}`, rec.Body.String())
			f.m.sys.handler = answerWith(500, `{"error":"`+secretMail+`","code":"internal","id":"`+rowMine+`"}`) // it is there, without a turn
			rec = f.send("POST", tc.target, tc.body)
			assert.Equal(t, 500, rec.Code)
			assert.JSONEq(t, `{"error":"internal","code":"internal"}`, rec.Body.String())
			f.m.sys.handler = http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(secretMail) })
			assert.Equal(t, 500, f.send("POST", tc.target, tc.body).Code)

			row, rejected := "chat "+tc.action, ""
			if tc.action == "create" {
				rejected = "rejected"
			}
			assert.Equal(t, []string{row + " 200  " + rowMine, row + " 200 " + rejected + " " + rowMine, row + " 409 lease_mismatch" + tc.execID,
				row + " 500 internal " + rowMine, row + " 500 engine_error" + tc.execID}, auditLines(t, f.m, f.id)[1:])
			turns, _, err := f.m.callers.TurnsSince(f.id, time.Now().Add(-time.Hour))
			require.NoError(t, err)
			assert.Equal(t, 5, turns)
		})
	}
}

// What does not get to the engine is no turn.
func TestTurn_Refused(t *testing.T) {
	f, rows := turnFixture(t, answerWith(200, `{}`))
	send := "/v1/executions/" + rowMine + "/messages"
	for _, tc := range []struct {
		target, body, code string
		status             int
	}{
		{"/v1/executions", `{}`, "provider_not_allowed", 400},
		{"/v1/executions", `{"resume_session_id":"x"}`, "field_not_allowed", 400},
		{"/v1/executions?x=1", f.turnBody(t), "bad_query", 400},
		{send, `{"lease_id":"l1","text":"hi","mode":"queue"}`, "field_not_allowed", 400},
		{send, `{"lease_id":"l1","text":"hi","attachments":[]}`, "field_not_allowed", 400},
		{send, `{"lease_id":"l1"}`, "bad_request", 400},
		{send, `{"text":"hi"}`, "bad_request", 400},
		{send, strings.Repeat(" ", callerBodyMax+1), "body_too_large", 413},
	} {
		rec := f.send("POST", tc.target, tc.body)
		assert.Equal(t, tc.status, rec.Code, tc.code)
		assert.Equal(t, tc.code, errorOf(rec))
	}
	for _, state := range []store.State{store.StateQueued, store.StateRunning, store.StateTerminated, store.StateFailed} {
		rows.state = state
		rec := f.send("POST", send, sendBody)
		assert.Equal(t, 409, rec.Code, state)
		assert.Equal(t, "execution_busy", errorOf(rec), state)
	}
	rows.state = store.StateIdle
	for range 2 {
		rows.rows = append(rows.rows, store.Execution{ID: string(rune('a' + len(rows.rows))), PrincipalID: f.self, Labels: f.id, State: store.StateRunning})
	}
	for _, tc := range turnCases {
		body := tc.body
		if body == "" {
			body = f.turnBody(t)
		}
		rec := f.send("POST", tc.target, body)
		assert.Equal(t, 429, rec.Code)
		assert.Equal(t, "caller_busy", errorOf(rec))
	}
	assert.Empty(t, f.asked)
	assert.Len(t, auditLines(t, f.m, f.id), 1+8+4+2, "each once")
	turns, _, err := f.m.callers.TurnsSince(f.id, time.Now().Add(-time.Hour))
	require.NoError(t, err)
	assert.Zero(t, turns)
}

// The directory is now a link to another caller's.
func TestCreate_DirSwapped(t *testing.T) {
	f, _ := turnFixture(t, answerWith(200, `{}`))
	c, err := f.m.callers.Get(f.id)
	require.NoError(t, err)
	body, other := f.turnBody(t), t.TempDir()
	require.NoError(t, os.Rename(c.Dir, c.Dir+"-old"))
	require.NoError(t, os.Symlink(other, c.Dir))
	rec := f.send("POST", "/v1/executions", body)
	assert.Equal(t, 400, rec.Code)
	assert.Equal(t, "cwd_not_allowed", errorOf(rec))
	assert.Empty(t, f.asked)
}

// As many as a caller can ask for at once: one is started at a time, and no more than may run.
func TestTurn_Concurrent(t *testing.T) {
	in, gate := make(chan struct{}, callerMaxRequests), make(chan struct{})
	var rows *turnRows
	var f *gatewayFixture
	f, rows = turnFixture(t, func(w http.ResponseWriter, r *http.Request) {
		in <- struct{}{}
		<-gate
		rows.rows = append(rows.rows, store.Execution{ID: string(rune('a' + len(rows.rows))), PrincipalID: f.self, Labels: f.id, State: store.StateRunning})
		answerWith(200, `{"id":"`+rowMine+`","state":"running"}`)(w, r)
	})
	gateway, out := f.m.CallerGateway(), make(chan *httptest.ResponseRecorder, callerMaxRequests)
	for i := range callerMaxRequests {
		tc := turnCases[i%2]
		if tc.body == "" {
			tc.body = f.turnBody(t)
		}
		r := f.writeRequest("POST", tc.target, tc.body)
		go func() {
			rec := httptest.NewRecorder()
			gateway.ServeHTTP(rec, r)
			out <- rec
		}()
	}
	<-in
	select {
	case <-in:
		t.Error("a second one is started next to the first")
	case <-time.After(100 * time.Millisecond): // passes however slow the host is
	}
	close(gate)
	codes := map[int]int{}
	for range callerMaxRequests {
		codes[answerOf(t, out).Code]++
	}
	assert.Equal(t, map[int]int{200: 2, 429: 2}, codes)
}

// Counting what runs is a read of the engine like any other: it waits for its place, and nothing starts without it.
func TestTurn_CountsInTheReadSlot(t *testing.T) {
	gate, reading := make(chan struct{}), make(chan struct{})
	f, rows := turnFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			close(reading)
			<-gate
		}
		answerWith(200, `{"items":[]}`)(w, r)
	})
	rows.then = func() { t.Error("counted") }
	f.m.listWait = 50 * time.Millisecond
	gateway, list := f.m.CallerGateway(), make(chan struct{})
	go func() {
		defer close(list)
		gateway.ServeHTTP(httptest.NewRecorder(), f.request("/v1/executions"))
	}()
	<-reading
	rec := httptest.NewRecorder()
	gateway.ServeHTTP(rec, f.writeRequest("POST", "/v1/executions", f.turnBody(t)))
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "nex_busy", errorOf(rec))
	close(gate)
	<-list
	assert.Len(t, f.asked, 1, "the list")
}

// What waits for the caller's lock while the caller is revoked is not started, and it does not wait for ever.
func TestTurn_WaitsForTheLock(t *testing.T) {
	for _, tc := range turnCases {
		f, _ := turnFixture(t, answerWith(200, `{}`))
		if tc.body == "" {
			tc.body = f.turnBody(t)
		}
		unlock, err := f.m.lockCaller(context.Background(), f.id)
		require.NoError(t, err)
		f.m.callerEngineWait = 50 * time.Millisecond
		rec := f.send("POST", tc.target, tc.body)
		assert.Equal(t, 503, rec.Code)
		assert.Equal(t, "nex_busy", errorOf(rec))
		f.m.callerEngineWait = 0

		waiting, out := make(chan struct{}), make(chan *httptest.ResponseRecorder, 1)
		r := f.writeRequest("POST", tc.target, tc.body)
		r = r.WithContext(watchedCtx{r.Context(), sync.OnceFunc(func() { close(waiting) })})
		go func() {
			rec := httptest.NewRecorder()
			f.m.CallerGateway().ServeHTTP(rec, r)
			out <- rec
		}()
		<-waiting
		_, err = f.m.callers.Revoke(f.id)
		require.NoError(t, err)
		unlock()
		rec = answerOf(t, out)
		assert.Equal(t, 401, rec.Code, tc.action)
		assert.Equal(t, "unauthorized", errorOf(rec))
		assert.Empty(t, f.asked)
	}
}

// What the engine has begun goes on when the client leaves, but not for ever; either way it is a turn.
func TestTurn_ClientGone(t *testing.T) {
	for _, tc := range turnCases {
		ctx, leave := context.WithCancel(context.Background())
		f, _ := turnFixture(t, func(w http.ResponseWriter, r *http.Request) {
			leave()
			if r.Context().Err() == nil {
				answerWith(200, tc.answer)(w, r)
			}
		})
		if tc.body == "" {
			tc.body = f.turnBody(t)
		}
		r := f.writeRequest("POST", tc.target, tc.body)
		p, _ := nexcallers.PrincipalFrom(r.Context())
		f.m.CallerGateway().ServeHTTP(httptest.NewRecorder(), r.WithContext(nexcallers.WithPrincipal(ctx, p)))
		f.m.delegateTimeout = 20 * time.Millisecond
		f.m.sys.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
			answerWith(500, `{"error":"x"}`)(w, r)
		})
		rec := f.send("POST", tc.target, tc.body)
		assert.Equal(t, 504, rec.Code, tc.action)
		assert.Equal(t, "engine_timeout", errorOf(rec))
		row := "chat " + tc.action
		assert.Equal(t, []string{row + " 200  " + rowMine, row + " 504 engine_timeout" + tc.execID}, auditLines(t, f.m, f.id)[1:])
	}
}

// No turn starts that is not counted.
func TestTurn_NoAudit(t *testing.T) {
	f, _ := turnFixture(t, answerWith(200, `{}`))
	db, err := sql.Open("sqlite", auditPath(f.m))
	require.NoError(t, err)
	_, err = db.Exec(`CREATE TRIGGER no BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'no'); END`)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	rec := f.send("POST", "/v1/executions", f.turnBody(t))
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "audit_unavailable", errorOf(rec))
	assert.Empty(t, f.asked)
}

// Against the real engine: all of an execution's life, and a second message into a directory that was swapped.
func TestCallerWrite_RealEngine(t *testing.T) {
	started := filepath.Join(t.TempDir(), "started")
	f := newMountFixtureWith(t, func(cfg *pdxconfig.Config) {
		cfg.Nex.Sandbox.ExtraProfiles = []string{"confined"}
		cfg.Nex.ClaudeBin = writeScript(t, t.TempDir(), "claude", strings.Replace(fakeTurnClaude, "head -n 1", "echo x >>'"+started+"'\nhead -n 1", 1))
	})
	root, err := filepath.EvalSymlinks(f.root)
	require.NoError(t, err)
	dir, other := filepath.Join(root, "chat"), filepath.Join(root, "other")
	require.NoError(t, os.Mkdir(dir, 0o755))
	require.NoError(t, os.Mkdir(other, 0o755))
	// the engine does not go on with a conversation that has no file, which the real claude writes
	project := filepath.Join(os.Getenv("HOME"), ".claude", "projects", regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(dir, "-"))
	require.NoError(t, os.MkdirAll(project, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(project, "sess-fake.jsonl"), nil, 0o600))
	c, _, err := f.m.callers.Create(callerdb.Spec{Name: "chat", Dir: dir, Models: []string{"haiku"}, Efforts: []string{"low"}, MaxRunning: 1,
		MaxTurnsPerHour: 10, MaxTurnSeconds: 60})
	require.NoError(t, err)
	srv := serveCaller(t, f.m)
	do := func(method, target, body string) map[string]any {
		t.Helper()
		req, err := http.NewRequest(method, srv.URL+RoutePrefix+target, strings.NewReader(body))
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", c.ID)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.Equal(t, 200, resp.StatusCode, "%s %s: %s", method, target, b)
		return fieldsOf(t, b)
	}
	got := do("POST", "/v1/executions", turnBodyOf(c))
	id, _ := got["id"].(string)
	require.NotEmpty(t, id)
	assert.Equal(t, "confined", got["effective_profile"])
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+RoutePrefix+"/v1/events?execution_id="+id+"&kind=execution.state_changed", nil)
	require.NoError(t, err)
	req.Header.Set("X-Test-Caller", c.ID)
	stream, err := srv.Client().Do(req)
	require.NoError(t, err)
	defer stream.Body.Close()
	lines := bufio.NewScanner(stream.Body)
	// what the execution is next: written with the state itself, where execution.terminal comes before it
	nextState := func() (state string) {
		t.Helper()
		for lines.Scan() {
			if data, ok := strings.CutPrefix(lines.Text(), "data: "); ok {
				state, _ = fieldsOf(t, []byte(data))["to"].(string)
				return state
			}
		}
		t.Fatal("the stream ended")
		return ""
	}
	require.Equal(t, "idle", nextState())
	e, err := f.m.sys.store.Get(ctx, id)
	require.NoError(t, err)
	assert.Equal(t, callerPrincipal(f.hostID, c.ID), e.PrincipalID)
	lease, _ := do("POST", "/v1/executions/"+id+"/attach", `{"mode":"control"}`)["lease_id"].(string)
	require.NotEmpty(t, lease)
	message := func(text string) string { return `{"lease_id":"` + lease + `","text":"` + text + `"}` }
	assert.Equal(t, "delivered", do("POST", "/v1/executions/"+id+"/messages", message("again"))["delivery"])
	require.Equal(t, "idle", nextState())
	starts := func() int {
		b, err := os.ReadFile(started)
		require.NoError(t, err)
		return strings.Count(string(b), "x")
	}
	assert.Equal(t, 2, starts())

	require.NoError(t, os.Rename(dir, dir+"-old"))
	require.NoError(t, os.Symlink(other, dir))
	req, err = http.NewRequest("POST", srv.URL+RoutePrefix+"/v1/executions/"+id+"/messages", strings.NewReader(message("elsewhere")))
	require.NoError(t, err)
	req.Header.Set("X-Test-Caller", c.ID)
	resp, err := srv.Client().Do(req)
	require.NoError(t, err)
	refused, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	resp.Body.Close()
	assert.Equal(t, 409, resp.StatusCode)
	assert.JSONEq(t, `{"error":"turn_failed_to_launch","code":"turn_failed_to_launch"}`, string(refused))
	assert.Equal(t, 2, starts(), "the swapped directory")

	assert.Equal(t, true, do("POST", "/v1/executions/"+id+"/terminate", `{"lease_id":"`+lease+`"}`)["terminated"])
	assert.Equal(t, true, do("POST", "/v1/executions/"+id+"/archive", `{"archived":true}`)["archived"])
	assert.Equal(t, "terminated", do("GET", "/v1/executions/"+id, "")["state"])
}
