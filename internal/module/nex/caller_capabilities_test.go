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
		for field, want := range map[string][]any{
			"events":          {"execution.terminal", "execution.interrupted", "execution.turn_stalled", "execution.state_changed", "execution.title_changed", "tool_use", "tool_result"},
			"provider_events": {"assistant", "user", "result"}, "transient_events": {"stream_event", "stream_snapshot"},
		} {
			assert.ElementsMatch(t, want, got[field], field)
			delete(got, field)
		}
		assert.Equal(t, map[string]any{
			"verbs": []any{"delegate", "get", "list", "attach", "send", "interrupt", "terminate", "archive"}, "providers": []any{"claude"},
			"sandbox_profiles": profiles, "sandbox_default_profile": "", "sandbox_max_profile": "",
			"delegate": map[string]any{"model_effort": true, "title": true, "writable_paths": false, "resume_session_id": false, "attachments": false,
				"start_idle": false, "disable_auto_memory": false},
			"send": map[string]any{"client_msg_id": true, "steer": []any{}, "steer_now": []any{}},
			"caller": map[string]any{"name": "chat", "models": []any{"haiku"}, "efforts": []any{"low"}, "writable_paths": []any{},
				"max_running": 2.0, "max_turns_per_hour": 30.0, "max_turn_seconds": 300.0},
		}, got)
		assert.Equal(t, true, get([]string{"out"})["delegate"].(map[string]any)["writable_paths"])
	}
}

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

	r := httptest.NewRequest("GET", RoutePrefix+"/v1/executions?label.msg=1&limit=5", nil)
	rec = httptest.NewRecorder()
	m.CallerGateway().ServeHTTP(rec, r.WithContext(nexcallers.WithPrincipal(r.Context(), nexcallers.Principal{ID: otherID})))
	assert.JSONEq(t, `{"items":[],"next_cursor":""}`, rec.Body.String())
}
