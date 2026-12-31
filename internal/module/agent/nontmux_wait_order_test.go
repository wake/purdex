package agent

// A hook that lands between a subagent's tool call passing its check and that
// call being sent, outside tmux (#4448).

import (
	"slices"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// nonTmuxGap runs before (if any), has X ask, then runs X's tool call with between landing just
// before it is sent. It returns the hook poster and the statuses sent since.
func nonTmuxGap(t *testing.T, before, between func(hook func(name, extra string))) (func(string, string), func() []string) {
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
	if before != nil {
		before(hook)
	}
	hook("PdxPermissionRequest", `,"agent_id":"agent-X","tool_name":"Write"`)
	orig := interruptBeforeNonTmuxSlotFn
	t.Cleanup(func() { interruptBeforeNonTmuxSlotFn = orig })
	interruptBeforeNonTmuxSlotFn = func(*Module) {
		interruptBeforeNonTmuxSlotFn = orig // the hooks sent here pass the seam too
		between(hook)
	}
	hook("PdxPostToolUse", `,"agent_id":"agent-X","tool_name":"Write"`)
	return hook, sent
}

func wantLastSent(t *testing.T, sent []string, want agentpkg.Status) {
	t.Helper()
	if !slices.Equal(sent[max(len(sent)-1, 0):], []string{string(want)}) {
		t.Fatalf("statuses sent = %v, want the last %s", sent, want)
	}
}

func TestNonTmuxWaitOrder_MainAskInGapKeepsWaiting(t *testing.T) {
	_, sent := nonTmuxGap(t, nil, func(hook func(string, string)) {
		hook("PdxPermissionRequest", `,"tool_name":"Write"`)
	})
	wantLastSent(t, sent(), agentpkg.StatusWaiting)
}

func TestNonTmuxWaitOrder_StopInGapKeepsIdle(t *testing.T) {
	_, sent := nonTmuxGap(t, nil, func(hook func(string, string)) {
		hook("PdxStop", `,"last_assistant_message":"done"`)
	})
	wantLastSent(t, sent(), agentpkg.StatusIdle)
}

func TestNonTmuxWaitOrder_SecondAskInGapKeepsItsRecord(t *testing.T) {
	hook, sent := nonTmuxGap(t, nil, func(hook func(string, string)) {
		hook("PdxPermissionRequest", `,"agent_id":"agent-X","tool_name":"Write"`)
	})
	wantLastSent(t, sent(), agentpkg.StatusWaiting)
	hook("PdxPostToolUse", `,"agent_id":"agent-X","tool_name":"Write"`)
	wantLastSent(t, sent(), agentpkg.StatusRunning)
}

// The main ask arrived before X's, so it leaves no record of its own.
func TestNonTmuxWaitOrder_EarlierMainAskFinishingInGapKeepsWaiting(t *testing.T) {
	var verify *hookGate
	var mainDone <-chan struct{}
	_, sent := nonTmuxGap(t, func(hook func(string, string)) {
		verify = gateVerification(t, "late-main") // after the module, which sets verifyEventFn
		mainDone = startHook(func() { hook("PdxPermissionRequest", `,"tool_name":"late-main"`) })
		await(t, verify.entered, "the main ask to be held")
	}, func(func(string, string)) {
		close(verify.release)
		await(t, mainDone, "the main ask")
	})
	wantLastSent(t, sent(), agentpkg.StatusWaiting)
}
