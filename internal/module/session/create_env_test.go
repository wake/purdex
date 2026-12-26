package session

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/tmux"
)

type fakeEnvSource []string

func (f fakeEnvSource) SessionEnv() []string { return f }

const envTestTag = "11111111-2222-4333-8444-555555555555"

func TestCreateSession_TakesTheAccountsEnvFromTheRegistry(t *testing.T) {
	mod, _, fake := newTestModule(t)
	mod.core.Registry.Register(accounts.EnvKey, fakeEnvSource{"CODEX_HOME=/a"})
	_, err := mod.CreateSessionContext(context.Background(), "tm-plain", t.TempDir())
	require.NoError(t, err)
	assert.Equal(t, []string{"CODEX_HOME=/a"}, fake.SessionEnv("tm-plain"))
	_, err = mod.CreateSessionTagged("tm-tagged", t.TempDir(), SessionTag{Option: "@pdx_spawn_op", Value: envTestTag})
	require.NoError(t, err)
	assert.Equal(t, []string{"CODEX_HOME=/a"}, fake.SessionEnv("tm-tagged"))
}

func TestCreateSession_NoAccountsServiceMeansNoEnv(t *testing.T) {
	mod, _, fake := newTestModule(t)
	_, err := mod.CreateSessionContext(context.Background(), "tm-plain", t.TempDir())
	require.NoError(t, err)
	assert.Empty(t, fake.SessionEnv("tm-plain"))
	mod.core.Registry.Register(accounts.EnvKey, "not an env source")
	_, err = mod.CreateSessionContext(context.Background(), "tm-other", t.TempDir())
	require.NoError(t, err)
	assert.Empty(t, fake.SessionEnv("tm-other"))
}

func TestCreateSessionEnv_OverrideIgnoresTheRegistry(t *testing.T) {
	mod, _, fake := newTestModule(t)
	mod.core.Registry.Register(accounts.EnvKey, fakeEnvSource{"CODEX_HOME=/a"})
	_, err := mod.CreateSessionEnv("tm-login", t.TempDir(), []string{"CLAUDE_CONFIG_DIR=/b"})
	require.NoError(t, err)
	assert.Equal(t, []string{"CLAUDE_CONFIG_DIR=/b"}, fake.SessionEnv("tm-login"))
	_, err = mod.CreateSessionEnv("tm-login2", t.TempDir(), nil)
	require.NoError(t, err)
	assert.Empty(t, fake.SessionEnv("tm-login2"), "an empty override is still an override")
}

func TestCreateSessionTagged_HalfDoneCreateWithEnvStillCleansUp(t *testing.T) {
	mod, _, fake := newTestModule(t)
	mod.core.Registry.Register(accounts.EnvKey, fakeEnvSource{"CODEX_HOME=/a"})
	fake.SetInstance("4471:1788740000")
	mod.tmuxInstanceFn = func(context.Context) string { return "4471:1788740000" }
	fake.FailSetTag = true
	_, err := mod.CreateSessionTagged("tm-1111111122", t.TempDir(), SessionTag{Option: "@pdx_spawn_op", Value: envTestTag})
	require.Error(t, err)
	assert.False(t, fake.HasSession("tm-1111111122"))
	assert.Equal(t, []tmux.KillIfInstanceCall{{SessionID: "$0", Expected: "4471:1788740000"}}, fake.KillIfInstanceCalls())
}
