package nex

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// Against the real engine: what it lists is what a caller's answer is cut from.
func TestCallerCapabilities(t *testing.T) {
	for _, confined := range []bool{true, false} {
		var extra []string
		profiles := []any{}
		if confined {
			extra, profiles = []string{"confined"}, []any{"confined"}
		}
		m, _ := realNex(t, extra)
		get := func(writable []string) map[string]any {
			sp := callerdb.Spec{Name: "chat", Dir: t.TempDir(), Models: []string{"haiku"}, Efforts: []string{"low"}, WritablePaths: writable,
				MaxRunning: 2, MaxTurnsPerHour: 30, MaxTurnSeconds: 300}
			if writable != nil {
				sp.Name = "writer"
			}
			c, _, err := m.callers.Create(sp)
			require.NoError(t, err)
			r := httptest.NewRequest("GET", RoutePrefix+"/v1/capabilities", nil)
			rec := httptest.NewRecorder()
			m.CallerGateway().ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: c.ID, Name: c.Name})))
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			got := fieldsOf(t, rec.Body.Bytes())
			assert.Equal(t, []any{map[string]any{"path": c.Dir}}, got["roots"])
			delete(got, "roots")
			return got
		}
		got := get(nil)
		assert.Equal(t, map[string]any{
			"verbs": []any{"get", "list"}, "providers": []any{"claude"},
			"sandbox_profiles": profiles, "sandbox_default_profile": "", "sandbox_max_profile": "",
			"events": []any{"execution.terminal", "execution.interrupted", "execution.message_accepted", "execution.interrupt_requested", "execution.turn_stalled",
				"execution.turn_orphaned", "execution.state_changed", "execution.terminated", "execution.archived", "execution.unarchived",
				"execution.title_changed", "tool_use", "tool_result"},
			"provider_events": []any{"assistant", "user", "result"}, "transient_events": []any{"stream_event", "stream_snapshot"},
			"delegate": map[string]any{"model_effort": true, "title": true, "writable_paths": false, "resume_session_id": false, "attachments": false,
				"start_idle": false, "disable_auto_memory": false},
			"send": map[string]any{"client_msg_id": true, "steer": []any{}, "steer_now": []any{}},
			"caller": map[string]any{"name": "chat", "models": []any{"haiku"}, "efforts": []any{"low"}, "writable_paths": []any{},
				"max_running": 2.0, "max_turns_per_hour": 30.0, "max_turn_seconds": 300.0},
		}, sortedEvents(got))
		assert.Equal(t, true, get([]string{"out"})["delegate"].(map[string]any)["writable_paths"])
	}
}

// sortedEvents puts the events in this package's order, which is not the engine's.
func sortedEvents(got map[string]any) map[string]any {
	for _, key := range []string{"events", "provider_events", "transient_events"} {
		has := map[any]bool{}
		for _, k := range got[key].([]any) {
			has[k] = true
		}
		sorted := []any{}
		for _, k := range eventOrder {
			if has[k] {
				sorted = append(sorted, k)
			}
		}
		got[key] = sorted
	}
	return got
}

var eventOrder = []string{"assistant", "user", "result", "stream_event", "stream_snapshot",
	"execution.terminal", "execution.interrupted", "execution.message_accepted", "execution.interrupt_requested", "execution.turn_stalled",
	"execution.turn_orphaned", "execution.state_changed", "execution.terminated", "execution.archived", "execution.unarchived",
	"execution.title_changed", "tool_use", "tool_result"}

// Every kind on the list is one this Nexen has: a renamed one turns this red instead of vanishing. The list read works on it too.
func TestCallerLists_MatchEngine(t *testing.T) {
	m, mux := realNex(t, nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", RoutePrefix+"/v1/capabilities", nil))
	var caps struct {
		Events    []string `json:"events"`
		Provider  []string `json:"provider_events"`
		Transient []string `json:"transient_events"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &caps))
	assert.Subset(t, append(append(caps.Events, caps.Provider...), caps.Transient...), callerEventKinds)
	assert.ElementsMatch(t, eventOrder, callerEventKinds)

	r := httptest.NewRequest("GET", RoutePrefix+"/v1/executions?label.msg=1&limit=5", nil)
	rec = httptest.NewRecorder()
	m.CallerGateway().ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: otherID})))
	assert.JSONEq(t, `{"items":[],"next_cursor":""}`, rec.Body.String())
}
