package conversation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// sessions.named_owner.v1 (#4635): /api/info announces it while the real conversation module runs, and only then.
func TestNamedOwnerCapability_FollowsTheModule(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{HostID: "h1:abc"}, Tmux: tmux.NewFakeExecutor(), Registry: core.NewServiceRegistry()})
	c.Registry.Register(agentKey, &tPanes{})
	c.Registry.Register(team.ApprovalFeedKey, &fakeFeed{})
	m := New()
	c.AddModule(m)
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	announced := func() bool {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/info", nil))
		var info struct{ Capabilities []string }
		if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil || len(info.Capabilities) == 0 {
			t.Fatalf("/api/info: %d %s", w.Code, w.Body.String())
		}
		return slices.Contains(info.Capabilities, "sessions.named_owner.v1")
	}
	if announced() {
		t.Fatal("announced before the module is up")
	}
	if err := m.Init(c); err != nil {
		t.Fatal(err)
	}
	if !announced() {
		t.Fatal("not announced while the module runs")
	}
	if err := m.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if announced() {
		t.Fatal("still announced after the module stopped")
	}
}
