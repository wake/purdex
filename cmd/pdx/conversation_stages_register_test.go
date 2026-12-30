package main

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
	conversationmod "github.com/wake/purdex/internal/module/conversation"
	"github.com/wake/purdex/internal/team"
)

// MS2-1: the real conversation module, registered into a real core, reports ready through the core, and /api/info announces
// conversations.stages.v1 only then (a fake core or a module without Status would never show it).
func TestRegisterServeModules_ConversationAnnouncesStages(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir(), Token: "t"}})
	require.NoError(t, registerServeModules(c, nil, nil))
	assert.True(t, c.Mounted("conversation"))

	caps := func() []string {
		info := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
		require.Equal(t, http.StatusOK, info.Code)
		var body struct{ Capabilities []string }
		require.NoError(t, json.Unmarshal(info.Body.Bytes(), &body))
		return body.Capabilities
	}
	assert.NotContains(t, caps(), "conversations.stages.v1", "not announced before the module has initialised")
	assert.NotContains(t, caps(), "sessions.send_now.v1")
	assert.NotContains(t, caps(), "conversations.prompts.v1")
	assert.NotContains(t, caps(), "conversations.search.v1")
	assert.NotContains(t, caps(), "conversations.codex.v1")

	require.NoError(t, c.InitModules())
	st, ok := c.ModuleStatus("conversation")
	require.True(t, ok, "the conversation module has no Status")
	assert.Equal(t, true, st["ready"])
	assert.Contains(t, caps(), "conversations.stages.v1")
	assert.Contains(t, caps(), "sessions.send_now.v1")
	assert.Contains(t, caps(), "conversations.prompts.v1")
	assert.Contains(t, caps(), "conversations.search.v1")
	assert.Contains(t, caps(), "conversations.codex.v1")

	require.NoError(t, c.StopModules(context.Background()))
	assert.NotContains(t, caps(), "conversations.codex.v1", "not announced once the module has stopped")
}

// stubModule is a dependency of the conversation module that only registers one service.
type stubModule struct {
	name, key string
	svc       any
}

func (s stubModule) Name() string         { return s.name }
func (stubModule) Dependencies() []string { return nil }
func (s stubModule) Init(c *core.Core) error {
	c.Registry.Register(s.key, s.svc)
	return nil
}
func (stubModule) RegisterRoutes(*http.ServeMux) {}
func (stubModule) Start(context.Context) error   { return nil }
func (stubModule) Stop(context.Context) error    { return nil }

// claudeOnlyAgent has Claude Code's owner lookup and nothing for Codex.
type claudeOnlyAgent struct{}

func (claudeOnlyAgent) ConfirmedOwners(context.Context, string) ([]agent.PaneOwner, error) {
	return nil, nil
}

// noApprovals is a team feed with nothing in it.
type noApprovals struct{}

func (noApprovals) SubscribeSession(string, func(string, team.Approval)) ([]team.Approval, func(), error) {
	return nil, func() {}, nil
}
func (noApprovals) HoldResponder() func() { return func() {} }

// P3b T5: an Init that fails for want of the Codex lookups announces no Codex capability.
func TestConversationWithoutCodexLookups_AnnouncesNoCodex(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir(), Token: "t"}})
	c.AddModule(stubModule{"agent", "agent.module", claudeOnlyAgent{}})
	c.AddModule(stubModule{"team", team.ApprovalFeedKey, noApprovals{}})
	c.AddModule(conversationmod.New())
	require.ErrorContains(t, c.InitModules(), "CodexSource")
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
	require.Equal(t, http.StatusOK, info.Code)
	assert.NotContains(t, info.Body.String(), "conversations.codex.v1")
}

// P7-1a: with the real modules registered, /api/info announces the roots name and no longer the quota name (iOS shows its quota block only on that one).
func TestRegisterServeModules_AnnouncesSessionRootsNotRelayQuota(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir(), Token: "t"}})
	require.NoError(t, registerServeModules(c, nil, nil))
	require.NoError(t, c.InitModules())
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
	require.Equal(t, http.StatusOK, info.Code)
	var body struct{ Capabilities []string }
	require.NoError(t, json.Unmarshal(info.Body.Bytes(), &body))
	assert.Contains(t, body.Capabilities, "team.session_roots.v1")
	assert.NotContains(t, body.Capabilities, "team.relay_quota.v1")
}
