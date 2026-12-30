package agent

import "github.com/wake/purdex/internal/notifylabel"

// Status represents the normalized agent status.
type Status string

const (
	StatusRunning Status = "running"
	StatusWaiting Status = "waiting"
	StatusIdle    Status = "idle"
	StatusError   Status = "error"
	StatusClear   Status = "clear"
)

// DeriveResult is the output of AgentProvider.DeriveStatus.
type DeriveResult struct {
	Status Status
	Valid  bool           // false = event should be ignored
	Model  string         // extracted model name (if any)
	Detail map[string]any // event-specific data for frontend notifications
	// Reason explains why Valid=false. Empty means truly unknown event name
	// ("event_not_in_catalog"). Non-empty signals a known event whose payload
	// cannot be mapped to a Status (e.g. "compact_ignored" for the cc
	// SessionStart compact subtype, or "notification_unknown_type" for an
	// unrecognized notification_type subtype). Handler uses this to keep
	// trace observability for known-but-unmappable events instead of folding
	// them into the generic catalog miss bucket. Ignored when Valid=true.
	Reason string
}

// DetailStrings copies only the non-empty string-valued keys present in raw
// into a new map, so an absent key stays absent rather than serializing as
// null in the WS payload's detail object.
func DetailStrings(raw map[string]any, keys ...string) map[string]any {
	out := make(map[string]any, len(keys))
	for _, k := range keys {
		if v, ok := raw[k].(string); ok && v != "" {
			out[k] = v
		}
	}
	return out
}

// NormalizedEvent is broadcast to WS subscribers.
type NormalizedEvent struct {
	AgentType    string         `json:"agent_type"`
	Status       string         `json:"status"`
	Model        string         `json:"model,omitempty"`
	Subagents    []SubagentRef  `json:"subagents"`
	RawEventName string         `json:"raw_event_name"`
	BroadcastTs  int64          `json:"broadcast_ts"`
	Detail       map[string]any `json:"detail,omitempty"`
	// Background is the corner symbol (lights v2, spec §7): "workflow",
	// "monitor", "schedule" or "". Always on the wire: "" clears it.
	Background string `json:"background"`
	// Source says what decided Status: "mod" (a live mod stream) or "hook".
	Source string `json:"source"`
	// Outcome is how the last turn ended (turnoutcome.go); Failure says why,
	// only with OutcomeFailed. Both absent when not known.
	Outcome string       `json:"outcome,omitempty"`
	Failure *TurnFailure `json:"failure,omitempty"`
	// StaleMs is how long a running light has had no evidence, as of the send
	// (the module's stale.go); absent otherwise.
	StaleMs int64 `json:"stale_ms,omitempty"`
	// Epoch and Seq order the `hook` frames of one daemon process (plan
	// U1-2b-2): Epoch is the daemon's boot id (suffixed "-n" after the n-th
	// counter rotation), Seq counts every hook frame the daemon has
	// broadcast, from 1, across all sessions. A client that sees a Seq other
	// than the last plus one has lost a frame. Always on the wire (never
	// omitted; a frame that did not come from the emit slot, such as a
	// subscribe-time replay, carries "" and 0): the nex.* lesson is that an
	// omitempty counter hides the first frame.
	Epoch string `json:"epoch"`
	Seq   uint64 `json:"seq"`
	// Snapshot marks a subscribe-time replay (U1-2b-3): the frame carries the
	// emit slot's high-water mark as Seq (not a new one), so a client takes it
	// as the state at that point, not as the next live frame.
	Snapshot bool `json:"snapshot,omitempty"`
	// FromProxy marks a Stop / StopFailure of a proxy subagent (a codex or opencode that the pane's main agent runs as
	// a tool): it ends a tool, not the main agent's turn, so a client raises no desktop notification and no unread
	// for it. Only present when true; the status itself is unchanged.
	FromProxy bool `json:"from_proxy,omitempty"`
	// NotifyLabel is what the daemon worked out for the notification title of this session (notify-title spec §3.4): the
	// persona's name, the task group and the tmux name. Absent for a worker, a session the daemon could not label yet, and
	// an older daemon; a client then titles the notification as it did before.
	NotifyLabel *notifylabel.Label `json:"notify_label,omitempty"`
	// ArrivedAt is when the hook arrived, in unix ms: the same value as its TurnEndEvent.At. In process only, and 0
	// on a frame that is not a hook's; BroadcastTs is the send order.
	ArrivedAt int64 `json:"-"`
}
