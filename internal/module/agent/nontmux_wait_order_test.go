package agent

// Hooks that land between a non-tmux hook passing its checks and it being sent
// (#4448).

import (
	"slices"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

const (
	nonTmuxAskX  = `,"agent_id":"agent-X","tool_name":"Write"`
	nonTmuxStopX = `,"last_assistant_message":"done"`
)

// nonTmuxSession returns a hook poster for one non-tmux session, and the
// statuses sent since the last call.
func nonTmuxSession(t *testing.T) (func(name, extra string), func() []string) {
	t.Helper()
	m := delegationModuleWithRealCCProvider(t)
	sub := m.core.Events.AddTestSubscriber()
	t.Cleanup(func() { m.core.Events.RemoveTestSubscriber(sub) })
	hook := func(name, extra string) {
		postOK(t, m, `{"tmux_session":"","tmux_pane_id":"","sender_pid":200,"sender_start_time":"t200","agent_type":"cc","purdex_name":"`+
			name+`","raw_event":{"session_id":"abc-123"`+extra+`}}`)
	}
	sent := func() (s []string) {
		for _, n := range drainBroadcasts(sub, 100*time.Millisecond) {
			s = append(s, n.Status)
		}
		return s
	}
	return hook, sent
}

// inNonTmuxGap runs between once, just before the next hook enters its slot.
func inNonTmuxGap(t *testing.T, between func()) {
	t.Helper()
	orig := interruptBeforeNonTmuxSlotFn
	t.Cleanup(func() { interruptBeforeNonTmuxSlotFn = orig })
	interruptBeforeNonTmuxSlotFn = func(*Module) {
		interruptBeforeNonTmuxSlotFn = orig // the hooks sent here pass the seam too
		between()
	}
}

func wantSent(t *testing.T, sent []string, want ...agentpkg.Status) {
	t.Helper()
	if !slices.EqualFunc(sent, want, func(a string, b agentpkg.Status) bool { return a == string(b) }) {
		t.Fatalf("statuses sent = %v, want %v", sent, want)
	}
}

// toolOvertaken has X ask, then runs X's tool call with between landing before it is sent.
func toolOvertaken(t *testing.T, name, extra string) (func(string, string), func() []string) {
	t.Helper()
	hook, sent := nonTmuxSession(t)
	hook("PdxPermissionRequest", nonTmuxAskX)
	inNonTmuxGap(t, func() { hook(name, extra) })
	hook("PdxPostToolUse", nonTmuxAskX)
	return hook, sent
}

func TestNonTmuxWaitOrder_MainAskInGapKeepsWaiting(t *testing.T) {
	_, sent := toolOvertaken(t, "PdxPermissionRequest", `,"tool_name":"Write"`)
	wantSent(t, sent(), agentpkg.StatusWaiting, agentpkg.StatusWaiting)
}

func TestNonTmuxWaitOrder_StopInGapKeepsIdle(t *testing.T) {
	_, sent := toolOvertaken(t, "PdxStop", nonTmuxStopX)
	wantSent(t, sent(), agentpkg.StatusWaiting, agentpkg.StatusIdle)
}

func TestNonTmuxWaitOrder_SecondAskInGapKeepsItsRecord(t *testing.T) {
	hook, sent := toolOvertaken(t, "PdxPermissionRequest", nonTmuxAskX)
	wantSent(t, sent(), agentpkg.StatusWaiting, agentpkg.StatusWaiting)
	hook("PdxPostToolUse", nonTmuxAskX)
	wantSent(t, sent(), agentpkg.StatusRunning)
	hook("PdxPostToolUse", nonTmuxAskX) // the same wait is answered only once
	wantSent(t, sent())
}

// A Stop sent ahead of X's ask must not take the ask's record with it.
func TestNonTmuxWaitOrder_StopAheadOfAskKeepsItsRecord(t *testing.T) {
	hook, sent := nonTmuxSession(t)
	inNonTmuxGap(t, func() { hook("PdxStop", nonTmuxStopX) })
	hook("PdxPermissionRequest", nonTmuxAskX)
	hook("PdxPostToolUse", nonTmuxAskX)
	wantSent(t, sent(), agentpkg.StatusIdle, agentpkg.StatusWaiting, agentpkg.StatusRunning)
}

// A hook that arrived before X's ask and finishes after it has no light to send.
func TestNonTmuxWaitOrder_OlderHookSendsNoLight(t *testing.T) {
	for _, older := range []struct{ test, name, extra string }{
		{"main ask", "PdxPermissionRequest", `,"tool_name":"late-older"`},
		{"main Stop", "PdxStop", `,"last_assistant_message":"late-older"`},
		{"other subagent ask", "PdxPermissionRequest", `,"agent_id":"agent-Y","tool_name":"late-older"`},
	} {
		t.Run(older.test, func(t *testing.T) {
			hook, sent := nonTmuxSession(t)
			verify := gateVerification(t, "late-older") // after the module, which sets verifyEventFn
			done := startHook(func() { hook(older.name, older.extra) })
			await(t, verify.entered, "the older hook to be held")
			hook("PdxPermissionRequest", nonTmuxAskX)
			inNonTmuxGap(t, func() {
				close(verify.release)
				await(t, done, "the older hook")
			})
			hook("PdxPostToolUse", nonTmuxAskX)
			wantSent(t, sent(), agentpkg.StatusWaiting, agentpkg.StatusRunning)
		})
	}
}
