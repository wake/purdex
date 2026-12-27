// internal/module/team/pause_retired_test.go — what the retired unattended quota pause (auto-relay retirement, phase 6) no longer
// does. Tests that need a leftover pause row create the old tables themselves, so removing the store code does not touch them.
package teammod

import (
	"net/http"
	"testing"

	peersmod "github.com/wake/purdex/internal/module/peers"
)

// The two routes are gone: a mux with no such pattern answers 404, whatever the session id.
func TestPauseRetired_TheRoutesAreGone(t *testing.T) {
	f := newFixture(t)
	for _, r := range []struct{ method, path string }{
		{http.MethodGet, "/api/team/paused"},
		{http.MethodPost, "/api/team/paused/sid-1/release"},
	} {
		if code, body := f.do(r.method, r.path, map[string]any{"client": map[string]string{"kind": "app", "label": "t"}}); code != http.StatusNotFound {
			t.Fatalf("%s %s = %d %s, want 404", r.method, r.path, code, body)
		}
	}
}

// The module no longer registers a gate for peers, so a leftover pause row cannot hold a message (peers answers "not paused" with no gate).
func TestPauseRetired_NoGateIsRegisteredForPeers(t *testing.T) {
	f := newFixture(t)
	if svc, ok := f.core.Registry.Get(peersmod.PauseGateKey); ok {
		t.Fatalf("the team module registered a pause gate: %T", svc)
	}
}
