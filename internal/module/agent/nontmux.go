package agent

import (
	"encoding/json"
	"log"
	"net/http"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// nonTmuxCodePrefix namespaces the agent code of a session that does not run
// in tmux. A tmux session code is a 6-char base36 token (internal/module/
// session/codec.go) and never contains '-', and exec workers use "exec-"
// (spa/src/lib/nex/worker-agent-status.ts), so "cc-<session id>" collides with
// neither. Like every agent code it is only unique per host: consumers key it
// with the host id (composite key), never on its own.
const nonTmuxCodePrefix = "cc-"

// NonTmuxAgentCode is the agent code of a non-tmux CC session.
func NonTmuxAgentCode(sessionID string) string { return nonTmuxCodePrefix + sessionID }

// interruptBeforeNonTmuxSlotFn runs between a non-tmux hook's checks and its
// emit slot: a seam so a test can let another hook win that window. Production
// never reassigns it.
var interruptBeforeNonTmuxSlotFn = func(*Module) {}

// handleNonTmuxEvent serves a verified hook event from a session that is not
// inside tmux. There is no pane, so no frame, projection or activity watcher
// exists for it: the status the provider derives is broadcast under the
// session-id-derived code, which is what the SPA's agent store consumes.
// stamp is the hook's arrival (handleEvent's entry), for the turn-end event.
// It always finishes the trace and writes the response.
func (m *Module) handleNonTmuxEvent(w http.ResponseWriter, req EventRequest, trace *hookTraceCollector, stamp turnEndStamp) {
	respond := func() {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	}
	var result agentpkg.DeriveResult
	var provider agentpkg.AgentProvider
	if m.registry != nil {
		if p, ok := m.registry.Get(req.AgentType); ok {
			provider = p
			result = provider.DeriveStatus(req.PurdexName, req.RawEvent)
		}
	}
	if !result.Valid {
		reason := result.Reason
		if reason == "" {
			reason = "event_not_in_catalog"
		}
		trace.Verify(req, "skipped", reason, nil)
		trace.Finish("completed", reason)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"status": "ok", "reason": reason})
		return
	}
	// A subagent's tool call carries the main session's id; it is not a status
	// signal of the main conversation (#2873).
	// The agent that caused the session's waiting clears it with its next tool
	// call (its permission prompt was granted); no frame exists to read, so the
	// light goes back to running.
	subagentTool := isSubagentToolUse(req, result)
	if subagentTool {
		if _, _, ok := m.takeSubagentWait(req, false); !ok {
			trace.Verify(req, "skipped", "subagent_tool_use", nil)
			trace.Finish("completed", "subagent_tool_use")
			respond()
			return
		}
	}
	// The event is accepted and derived (nothing below can fail it): the turn end goes out here, before the
	// emit, with no lock held. A rejected or invalid event returned above and publishes nothing (#2115).
	m.publishTurnEnd(req, provider, m.classifyLifecycleForReq(req), FrameTraceMeta{}, stamp)
	if m.core == nil || m.core.Events == nil {
		trace.Finish("completed", "emit_skipped")
		respond()
		return
	}
	code := NonTmuxAgentCode(req.SessionID)
	// No pane, so no projection: the slot is entered with an empty session
	// name and the frame comes from the derive result alone.
	var normalized agentpkg.NormalizedEvent
	interruptBeforeNonTmuxSlotFn(m)
	sent := m.emitSession(kindNonTmux, code, "", func(*SessionProjection) (agentpkg.NormalizedEvent, bool) {
		// In the slot: the wait record and the light must change in one order.
		if subagentTool {
			prior, _, ok := m.takeSubagentWait(req, true)
			if !ok {
				return agentpkg.NormalizedEvent{}, false
			}
			result.Status = prior
		} else if req.AgentType == "cc" && result.Status != "" {
			var accepted bool
			if result.Status == agentpkg.StatusWaiting {
				accepted = m.noteWaiting(req, "")
			} else {
				accepted = m.dropWait(req)
			}
			if !accepted {
				return agentpkg.NormalizedEvent{}, false
			}
		}
		normalized = buildProjectionNormalized(nil, req.AgentType, req.PurdexName, time.Now().UnixNano(), result)
		return normalized, true
	})
	if !sent {
		trace.Finish("completed", "stale_hook")
		respond()
		return
	}
	if isDevMode() {
		log.Printf("[broadcast] session=%s non_tmux=true raw_event_name=%s", code, normalized.RawEventName)
	}
	trace.Emit(normalized, normalized.AgentType, normalized.RawEventName, "broadcasted", "non_tmux")
	trace.Finish("completed", "emit_broadcasted")
	respond()
}
