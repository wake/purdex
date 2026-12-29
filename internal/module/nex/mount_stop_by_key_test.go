package nex

import (
	"encoding/json"
	"net/http"
	"testing"
)

// TestMountStopByKey: voiding a client_msg_id and interrupting a named turn
// (Nexen v0.28.0) pass through the mount, and the engine declares both.
func TestMountStopByKey(t *testing.T) {
	f := newMountFixture(t)
	var caps struct {
		Send struct {
			Void struct{ Method, Path string } `json:"void"`
		} `json:"send"`
		Interrupt struct {
			TurnID bool `json:"turn_id"`
		} `json:"interrupt"`
	}
	f.doJSON(t, http.MethodGet, "/api/nex/v1/capabilities", nil, &caps)
	if want := RoutePrefix + "/v1/executions/{id}/messages/void"; caps.Send.Void.Method != http.MethodPost || caps.Send.Void.Path != want {
		t.Errorf("send.void = %+v, want POST %s", caps.Send.Void, want)
	}
	if !caps.Interrupt.TurnID {
		t.Error("interrupt.turn_id is not declared")
	}

	id := f.delegate(t)
	f.waitTurnDone(t, id, 1)
	base := "/api/nex/v1/executions/" + id

	var voided struct{ Result string }
	f.doJSON(t, http.MethodPost, base+"/messages/void", map[string]string{"client_msg_id": "k1"}, &voided)
	if voided.Result != "voided" {
		t.Errorf("void = %q, want voided", voided.Result)
	}
	// The key is judged before the lease, so no lease is needed to see it.
	wantCode(t, f, base+"/messages", map[string]string{"client_msg_id": "k1", "text": "x"}, "client_msg_voided")

	var lease struct {
		LeaseID string `json:"lease_id"`
	}
	f.doJSON(t, http.MethodPost, base+"/attach", map[string]string{"mode": "control"}, &lease)
	wantCode(t, f, base+"/interrupt", map[string]string{"lease_id": lease.LeaseID, "turn_id": "no-such-turn"}, "turn_not_live")
}

// wantCode posts body and expects a 409 carrying code.
func wantCode(t *testing.T, f *mountFixture, path string, body any, code string) {
	t.Helper()
	status, raw := f.do(t, http.MethodPost, path, body)
	var e struct{ Code string }
	_ = json.Unmarshal(raw, &e)
	if status != http.StatusConflict || e.Code != code {
		t.Errorf("POST %s = %d %s, want 409 %s", path, status, raw, code)
	}
}
