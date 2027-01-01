package nex

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"lab.protype.tw/wake/nexen/execution"

	pdxconfig "github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// endlessClaude begins a turn and does not end it: it waits for as long as the engine keeps its input open.
const endlessClaude = `#!/bin/sh
head -n 1 >/dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-'$$'","capabilities":[]}'
echo '{"type":"assistant","session_id":"sess-'$$'","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}'
cat >/dev/null
`

// Against the real engine, which stops only the processes it has started: a turn that takes too long is interrupted, and what runs at
// a revocation is ended. Somebody else's turn, on the same engine and running for as long, goes on through both.
func TestCallerStop_RealEngine(t *testing.T) {
	f := newMountFixtureWith(t, func(cfg *pdxconfig.Config) {
		cfg.Nex.Sandbox.ExtraProfiles = []string{"confined"}
		cfg.Nex.ClaudeBin = writeScript(t, t.TempDir(), "claude", endlessClaude)
	})
	root, err := filepath.EvalSymlinks(f.root)
	require.NoError(t, err)
	dir := filepath.Join(root, "chat")
	require.NoError(t, os.Mkdir(dir, 0o755))
	c, _, err := f.m.callers.Create(callerdb.Spec{Name: "chat", Dir: dir, Models: []string{"haiku"}, Efforts: []string{"low"}, MaxRunning: 1,
		MaxTurnsPerHour: 10, MaxTurnSeconds: 300})
	require.NoError(t, err)
	srv := serveCaller(t, f.m)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// its running turn, once claude has answered
	running := func(id string) (turnID string) {
		t.Helper()
		waitFor(t, "a running turn of "+id, func() bool {
			turns, err := f.m.sys.turns.RunningTurns(ctx)
			require.NoError(t, err)
			for _, turn := range turns {
				if turn.ExecutionID == id {
					turnID = turn.ID
				}
			}
			e, err := f.m.sys.store.Get(ctx, id)
			require.NoError(t, err)
			return turnID != "" && strings.HasPrefix(e.SessionID, "sess-")
		})
		return turnID
	}
	create := func() string {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, "POST", srv.URL+RoutePrefix+"/v1/executions", strings.NewReader(turnBodyOf(c)))
		require.NoError(t, err)
		req.Header.Set("X-Test-Caller", c.ID)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.Equal(t, 200, resp.StatusCode, "%s", b)
		id, _ := fieldsOf(t, b)["id"].(string)
		require.NotEmpty(t, id)
		return id
	}
	stateOf := func(id string) string {
		t.Helper()
		e, err := f.m.sys.store.Get(ctx, id)
		require.NoError(t, err)
		return string(e.State)
	}

	others := f.delegate(t)
	othersTurn := running(others)
	untouched := func(when string) {
		t.Helper()
		assert.Equal(t, "running", stateOf(others), when)
		assert.Equal(t, othersTurn, running(others), when)
		for _, ev := range f.events(t, others) {
			assert.NotContains(t, ev.Kind, "interrupt", when)
		}
	}

	first := create()
	turn := running(first)
	sweep := &callerSweep{m: f.m, unconfirmed: map[string]bool{}}
	sweep.once(ctx)
	assert.Equal(t, turn, running(first), "in time")
	f.m.callerNow = func() time.Time { return time.Now().Add(301 * time.Second) }
	sweep.once(ctx)
	assert.Equal(t, "idle", stateOf(first))
	assert.Equal(t, "chat turn_timeout 200  "+first, last(auditLines(t, f.m, c.ID)))
	untouched("after the sweep")

	f.m.callerNow = nil
	second := create()
	running(second)
	rec := httptest.NewRecorder()
	f.srv.Config.Handler.ServeHTTP(rec, httptest.NewRequest("DELETE", "/api/nex-callers/"+c.ID, nil).WithContext(adminCtx))
	require.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `{"revoked":true,"stopped":["`+second+`"],"failed":[],"pending":false,"engine":true}`, rec.Body.String())
	assert.Equal(t, "terminated", stateOf(second))
	assert.Equal(t, "idle", stateOf(first))
	assert.Equal(t, "chat revoked 200  "+second, last(auditLines(t, f.m, c.ID)))
	untouched("after the revocation")

	ctl, herr := f.m.takeControl(ctx, others, "", f.m.internalPrincipal()) // the engine waits for it when the test is over
	require.Nil(t, herr)
	defer ctl.release()
	require.NoError(t, f.m.terminateExecution(ctx, execution.TerminateRequest{ExecutionID: others, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID}))
}

func last(lines []string) string { return lines[len(lines)-1] }
