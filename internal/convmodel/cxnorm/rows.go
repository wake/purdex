package cxnorm

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"

	"github.com/wake/purdex/internal/convmodel"
)

// The rows of a rollout file, only the fields that are read.

type rawRow struct {
	Timestamp string          `json:"timestamp"`
	Ordinal   whole           `json:"ordinal"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type rawMeta struct {
	HistoryMode    string `json:"history_mode"`
	InheritedUntil whole  `json:"subagent_history_start_ordinal"`
}

type rawEvent struct {
	Type       string          `json:"type"`
	TurnID     string          `json:"turn_id"`
	DurationMS whole           `json:"duration_ms"`
	StartedMS  whole           `json:"started_at_ms"`
	EndedMS    whole           `json:"completed_at_ms"`
	Reason     string          `json:"reason"`
	Error      json.RawMessage `json:"error"`
	Item       json.RawMessage `json:"item"`
}

type rawError struct {
	Message string          `json:"message"`
	Info    json.RawMessage `json:"codex_error_info"`
}

type rawItem struct {
	Type    string `json:"type"`
	ID      string `json:"id"`
	Kind    string `json:"kind"` // Extension, SubAgentActivity
	AgentID string `json:"agent_thread_id"`
	Phase   string `json:"phase"`
	Content []struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		ImageURL string `json:"image_url"`
	} `json:"content"`
	SummaryText []string `json:"summary_text"` // Reasoning
	Text        string   `json:"text"`         // Plan
}

// decode is json.Unmarshal that lets a field of the wrong type drop alone:
// encoding/json goes on with the others and reports it at the end.
func decode(b []byte, v any) bool {
	err := json.Unmarshal(b, v)
	var mistyped *json.UnmarshalTypeError
	return err == nil || errors.As(err, &mistyped)
}

// whole is an optional non-negative integer. A plain *int64 would be left
// pointing at 0 by a value of the wrong type.
type whole struct{ p *int64 }

func (w *whole) UnmarshalJSON(b []byte) error {
	var v *int64
	if json.Unmarshal(b, &v) == nil && v != nil && *v >= 0 {
		w.p = v
	}
	return nil
}

const (
	maxErrorKind    = 256
	maxErrorMessage = 4 << 10
)

// turnError is nil when the row has no error object.
func turnError(raw json.RawMessage) *convmodel.TurnError {
	if len(raw) == 0 || raw[0] != '{' {
		return nil
	}
	var e rawError
	decode(raw, &e)
	kind, _ := convmodel.CapText(enumName(e.Info), maxErrorKind)
	message, _ := convmodel.CapText(e.Message, maxErrorMessage)
	return &convmodel.TurnError{Kind: kind, Message: message}
}

// enumName reads a Rust enum value: a string, or, when it carries data, an
// object keyed by the variant's name.
func enumName(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil || len(m) == 0 {
		return ""
	}
	return slices.Sorted(maps.Keys(m))[0]
}
