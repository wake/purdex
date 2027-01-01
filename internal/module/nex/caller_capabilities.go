package nex

import (
	"encoding/json"
	"net/http"
	"slices"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
)

// callerVerbs is what a caller can do now.
var callerVerbs = []string{"delegate", "get", "list", "attach", "send", "interrupt", "terminate", "archive"}

// handleCapabilities is the engine's capabilities as they are for this caller (caller token spec §9).
func (g *callerGateway) handleCapabilities(w http.ResponseWriter, r *http.Request) {
	q, ok := g.query(w, r, oneOf())
	if !ok {
		return
	}
	engine, ok := g.read(w, r, "/v1/capabilities", q)
	if !ok {
		return
	}
	p, _ := nexcallers.PrincipalFrom(r.Context())
	c, err := g.m.callers.Get(p.ID)
	if err != nil {
		g.log(r, "reading the caller failed")
		callerError(w, http.StatusServiceUnavailable, "nex_unavailable")
		return
	}
	// only is the values of one of the engine's lists that are in allowed
	only := func(field string, allowed ...string) []string {
		var has []string
		_ = json.Unmarshal(engine[field], &has) // a list this cannot read offers nothing
		return slices.DeleteFunc(append([]string{}, has...), func(s string) bool { return !slices.Contains(allowed, s) })
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"verbs":                   callerVerbs,
		"providers":               []string{"claude"},
		"sandbox_profiles":        only("sandbox_profiles", "confined"),
		"sandbox_default_profile": "",
		"sandbox_max_profile":     "",
		"roots":                   []map[string]string{{"path": c.Dir}},
		"events":                  only("events", callerEventKinds...),
		"provider_events":         only("provider_events", callerEventKinds...),
		"transient_events":        only("transient_events", callerEventKinds...),
		"delegate": map[string]bool{
			"model_effort": true, "title": true, "writable_paths": len(c.WritablePaths) > 0,
			"resume_session_id": false, "attachments": false, "start_idle": false, "disable_auto_memory": false,
		},
		"send": map[string]any{"client_msg_id": true, "steer": []string{}, "steer_now": []string{}},
		"caller": map[string]any{
			"name": c.Name, "models": c.Models, "efforts": c.Efforts, "writable_paths": append([]string{}, c.WritablePaths...),
			"max_running": c.MaxRunning, "max_turns_per_hour": c.MaxTurnsPerHour, "max_turn_seconds": c.MaxTurnSeconds,
		},
	})
}
