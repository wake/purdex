package nex

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"

	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/store"
)

// backendSub gives the env a real broadcaster and a nex=v1 subscriber to it.
func (e *handoffEnv) backendSub(t *testing.T) *core.EventSubscriber {
	t.Helper()
	e.m.core = &core.Core{Events: core.NewEventsBroadcaster(), BootID: "boot-1"}
	sub := e.m.core.Events.AddTestSubscriberWith(core.FeatureNexV1)
	t.Cleanup(func() { e.m.core.Events.RemoveTestSubscriber(sub) })
	return sub
}

// onlyBackend asserts exactly one conversation.backend frame is queued and returns it.
func onlyBackend(t *testing.T, sub *core.EventSubscriber) (core.HostEvent, backendValue) {
	t.Helper()
	ev, v, _ := nextBackend(t, sub)
	noFrame(t, sub, 30*time.Millisecond)
	return ev, v
}

func TestBackendEvent_Handoff(t *testing.T) {
	t.Run("success: one frame", func(t *testing.T) {
		env := newHandoffEnv(t)
		sub := env.backendSub(t)
		env.svc.result.State = store.StateRunning
		status, body := env.post(t, hoCode, goodBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		ev, v := onlyBackend(t, sub)
		assert.Equal(t, hoCode, ev.Session)
		assert.Equal(t, backendValue{"claude", hoSessionID, "execution", "exec-1", hoCode, "handoff"}, v)
	})
	t.Run("a 200 whose state is failed still sends one", func(t *testing.T) {
		env := newHandoffEnv(t)
		sub := env.backendSub(t)
		env.svc.result.State = store.StateFailed
		status, body := env.post(t, hoCode, goodBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		_, v := onlyBackend(t, sub)
		assert.Equal(t, "execution", v.Backend)
	})
	t.Run("rejected (409): none", func(t *testing.T) {
		env := newHandoffEnv(t)
		sub := env.backendSub(t)
		withSessionInTmux(env)
		env.svc.result = execution.Result{ID: "exec-1", State: store.StateRejected, RejectReason: "policy"}
		reviveCCAfterKeys(env)
		status, _ := env.post(t, hoCode, goodBody())
		require.Equal(t, http.StatusConflict, status)
		noFrame(t, sub, 30*time.Millisecond)
	})
}

func TestBackendEvent_Takeback(t *testing.T) {
	t.Run("success: one frame", func(t *testing.T) {
		env := newTakebackEnv(t)
		sub := env.backendSub(t)
		status, body := env.post(t, hoCode, takebackBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		ev, v := onlyBackend(t, sub)
		assert.Equal(t, hoCode, ev.Session)
		assert.Equal(t, backendValue{"claude", tbSessionID, "terminal", tbExecID, hoCode, "takeback"}, v)
	})
	t.Run("resume fails: none", func(t *testing.T) {
		env := newTakebackEnv(t)
		sub := env.backendSub(t)
		env.m.rollbackWait = 50 * time.Millisecond
		env.sessions.sessions[hoCode].Name = "other"
		status, _ := env.post(t, hoCode, takebackBody())
		require.Equal(t, http.StatusGatewayTimeout, status)
		noFrame(t, sub, 30*time.Millisecond)
	})
	t.Run("resume ok, exit fails: still one", func(t *testing.T) {
		env := newTakebackEnv(t)
		sub := env.backendSub(t)
		env.svc.terminateErr = errors.New("engine wedged")
		env.svc.archiveErr = errors.New("db locked")
		status, body := env.post(t, hoCode, takebackBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		require.Equal(t, "terminate_failed", body["exit_error"])
		_, v := onlyBackend(t, sub)
		assert.Equal(t, "takeback", v.Cause)
	})
}

func TestBackendEvent_TakeToTerminal(t *testing.T) {
	t.Run("success: one frame", func(t *testing.T) {
		env := newTTEnv(t)
		sub := env.backendSub(t)
		status, body := env.post(t, tbExecID, ttBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		code := body["session"].(map[string]any)["code"]
		require.NotEmpty(t, code)
		ev, v := onlyBackend(t, sub)
		assert.Equal(t, code, ev.Session)
		assert.Equal(t, backendValue{"claude", tbSessionID, "terminal", tbExecID, code.(string), "take_to_terminal"}, v)
	})
	t.Run("resume fails: none", func(t *testing.T) {
		env := bareTTEnv(t)
		sub := env.backendSub(t)
		env.m.rollbackWait = 50 * time.Millisecond
		status, _ := env.post(t, tbExecID, ttBody())
		require.Equal(t, http.StatusGatewayTimeout, status)
		noFrame(t, sub, 30*time.Millisecond)
	})
	t.Run("resume ok, exit fails: still one", func(t *testing.T) {
		env := newTTEnv(t)
		sub := env.backendSub(t)
		env.svc.terminateErr = errors.New("engine wedged")
		env.svc.archiveErr = errors.New("db locked")
		status, body := env.post(t, tbExecID, ttBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		require.Equal(t, "terminate_failed", body["exit_error"])
		onlyBackend(t, sub)
	})
	t.Run("the row already exited (wasLive false), resume ok: still one", func(t *testing.T) {
		env := newTTEnv(t)
		sub := env.backendSub(t)
		e := ttExec(store.StateTerminated)
		e.ArchivedAt = 7
		env.store.script(e)
		status, body := env.post(t, tbExecID, ttBody())
		require.Equal(t, http.StatusOK, status, "%v", body)
		require.Equal(t, true, body["exited"])
		_, v := onlyBackend(t, sub)
		assert.Equal(t, tbExecID, v.ExecutionID)
	})
}

func TestBackendEvent_ManualResume(t *testing.T) {
	env := newHandoffEnv(t)
	sub := env.backendSub(t)
	liveTerminal(env, true)
	fakeStore(env).listRows = []store.Execution{row("E1", "idle", false, tS, "", 1)}
	env.svc.lease = store.Lease{ID: "L-d"}
	env.m.onSessionStart(ev("resume"))
	// the existing nex-worker-exited is untouched and comes first; take the backend frame
	var got core.HostEvent
	for i := 0; i < 2; i++ {
		got, _ = nextFrame(t, sub)
		if got.Type == "conversation.backend" {
			break
		}
	}
	require.Equal(t, "conversation.backend", got.Type)
	_, v, _ := decodeBackend(t, got)
	assert.Equal(t, backendValue{"claude", tS, "terminal", "E1", "proj-2", "manual_resume"}, v)
	assert.Equal(t, "proj-2", got.Session)
}
