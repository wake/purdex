package nex

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/module/session"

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

// backendFrames drains the queue and returns the conversation.backend frames and every type seen, in order.
func backendFrames(t *testing.T, sub *core.EventSubscriber) (frames []core.HostEvent, types []string) {
	t.Helper()
	for {
		select {
		case raw := <-sub.SendCh():
			var ev core.HostEvent
			require.NoError(t, json.Unmarshal(raw, &ev))
			types = append(types, ev.Type)
			if ev.Type == "conversation.backend" {
				frames = append(frames, ev)
			}
		case <-time.After(30 * time.Millisecond):
			return frames, types
		}
	}
}

func TestBackendEvent_ManualResume(t *testing.T) {
	setup := func(t *testing.T, w store.Execution) (*handoffEnv, *core.EventSubscriber) {
		env := newHandoffEnv(t)
		sub := env.backendSub(t)
		liveTerminal(env, true)
		fakeStore(env).listRows = []store.Execution{w}
		env.svc.lease = store.Lease{ID: "L-d"}
		return env, sub
	}
	t.Run("the worker exits: one frame, tmux_session is the session's code, not the hook's tmux name", func(t *testing.T) {
		env, sub := setup(t, row("E1", "idle", false, tS, "", 1))
		env.sessions.sessions["p2c"] = &session.SessionInfo{Code: "p2c", Name: "proj-2"}
		env.m.onSessionStart(ev("resume"))
		frames, types := backendFrames(t, sub)
		require.Len(t, frames, 1, "%v", types)
		assert.Contains(t, types, "nex-worker-exited", "the existing event is still sent")
		_, v, _ := decodeBackend(t, frames[0])
		assert.Equal(t, backendValue{"claude", tS, "terminal", "E1", "p2c", "manual_resume"}, v)
		assert.Equal(t, "p2c", frames[0].Session)
	})
	t.Run("a tmux name no session has: tmux_session is empty", func(t *testing.T) {
		env, sub := setup(t, row("E1", "idle", false, tS, "", 1))
		env.m.onSessionStart(ev("resume"))
		frames, _ := backendFrames(t, sub)
		require.Len(t, frames, 1)
		_, v, _ := decodeBackend(t, frames[0])
		assert.Equal(t, "", v.TmuxSession)
	})
	t.Run("a non-pdx holder keeps the worker (held_by): the terminal runs S all the same, one frame and no worker-exited", func(t *testing.T) {
		w := row("E1", "idle", false, tS, "", 1)
		w.LeaseID, w.LeasePrincipalID, w.LeaseExpiresAt = "L-p", "ploom:agent-7", nowMs()+60_000
		env, sub := setup(t, w)
		env.svc.acquireErr = store.ErrLeaseHeld
		env.m.onSessionStart(ev("resume"))
		frames, types := backendFrames(t, sub)
		require.Len(t, frames, 1, "%v", types)
		assert.NotContains(t, types, "nex-worker-exited")
		_, v, _ := decodeBackend(t, frames[0])
		assert.Equal(t, backendValue{"claude", tS, "terminal", "E1", "", "manual_resume"}, v)

		// The worker stays live: the same terminal run seen again (another hook, an overflow reconcile) is not a new switch.
		env.m.onSessionStart(ev("resume"))
		env.m.onSessionStart(agent.SessionStartEvent{Overflow: true})
		frames, types = backendFrames(t, sub)
		assert.Empty(t, frames, "%v", types)

		// A new terminal run of S is one, also while the older terminal still runs it (the lookup lists the older frame first).
		env.terminals.live[tS] = append(env.terminals.live[tS], agent.TerminalSession{FrameID: "F2", PaneID: "%5", SessionID: tS, AgentType: "cc", Verified: true})
		env.m.onSessionStart(ev("resume"))
		frames, _ = backendFrames(t, sub)
		assert.Len(t, frames, 1)

		// Seen again, or the older terminal gone: nothing new.
		env.m.onSessionStart(ev("resume"))
		env.terminals.live[tS] = env.terminals.live[tS][1:]
		env.m.onSessionStart(agent.SessionStartEvent{Overflow: true})
		frames, types = backendFrames(t, sub)
		assert.Empty(t, frames, "%v", types)
	})
	t.Run("an exit that failed for another reason is retried, not announced", func(t *testing.T) {
		env, sub := setup(t, row("E1", "idle", false, tS, "", 1))
		env.svc.terminateErr = errors.New("engine wedged")
		env.svc.archiveErr = errors.New("db locked")
		env.m.onSessionStart(ev("resume"))
		frames, types := backendFrames(t, sub)
		assert.Empty(t, frames, "%v", types)
	})
}
