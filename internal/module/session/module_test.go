package session

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
)

// newTestModule creates a SessionModule with in-memory MetaStore and FakeExecutor,
// already initialised via Core. Returns the module, meta store, and fake executor.
func newTestModule(t testing.TB) (*SessionModule, *store.MetaStore, *tmux.FakeExecutor) {
	t.Helper()

	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { meta.Close() })

	fake := tmux.NewFakeExecutor()
	mod := NewSessionModule(meta)
	// The fake's server identity, not `tmux display-message` on the host (#4239).
	mod.tmuxInstanceFn = instanceOf(fake.Instance)

	c := core.New(core.CoreDeps{
		Tmux:     fake,
		Registry: core.NewServiceRegistry(),
	})
	require.NoError(t, mod.Init(c))
	// Seed the watcher as Start would (the fake's server is up) without
	// starting it: a module left "down" would run the create-time recovery
	// (#1474 spec D4) on every create.
	mod.wstate.setTmuxAlive(fake.TmuxAlive())

	return mod, meta, fake
}

func TestSessionModuleName(t *testing.T) {
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	defer meta.Close()

	mod := NewSessionModule(meta)
	assert.Equal(t, "session", mod.Name())
}

func TestSessionModuleRegistersProvider(t *testing.T) {
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	defer meta.Close()

	fake := tmux.NewFakeExecutor()
	mod := NewSessionModule(meta)

	reg := core.NewServiceRegistry()
	c := core.New(core.CoreDeps{
		Tmux:     fake,
		Registry: reg,
	})

	err = mod.Init(c)
	require.NoError(t, err)

	svc, ok := reg.Get(RegistryKey)
	assert.True(t, ok, "SessionProvider should be registered")

	_, isProvider := svc.(SessionProvider)
	assert.True(t, isProvider, "registered service should implement SessionProvider")
}

func TestSessionModuleStartResetsStaleModes(t *testing.T) {
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	defer meta.Close()

	// Pre-populate stale meta (includes legacy "term" and "jsonl" values for upgrade path)
	require.NoError(t, meta.SetMeta("$0", store.SessionMeta{Mode: "legacy-stream"}))
	require.NoError(t, meta.SetMeta("$1", store.SessionMeta{Mode: "term"}))
	require.NoError(t, meta.SetMeta("$2", store.SessionMeta{Mode: "jsonl"}))

	fake := tmux.NewFakeExecutor()
	mod := NewSessionModule(meta)
	mod.tmuxInstanceFn = instanceOf(fake.Instance)
	mod.waitForFn = blockUntilDone

	c := core.New(core.CoreDeps{
		Tmux:     fake,
		Registry: core.NewServiceRegistry(),
	})
	require.NoError(t, mod.Init(c))

	// Start should reset stale modes
	err = mod.Start(context.Background())
	require.NoError(t, err)
	// Start runs the watcher; left running, it read the host's tmux every 5 s for the rest of the package (#4239).
	defer func() { _ = mod.Stop(context.Background()) }()

	m0, _ := meta.GetMeta("$0")
	m1, _ := meta.GetMeta("$1")
	m2, _ := meta.GetMeta("$2")
	assert.Equal(t, "terminal", m0.Mode)
	assert.Equal(t, "terminal", m1.Mode)
	assert.Equal(t, "terminal", m2.Mode)
}

// TestSessionModuleRegistersHandoffLocks: the per-session handoff lock is
// one instance for the whole daemon, owned by the session module and
// published under HandoffLocksKey — nex takes it from the registry rather
// than building its own, so a nex handoff and a nex take-back on the same
// session exclude each other.
func TestSessionModuleRegistersHandoffLocks(t *testing.T) {
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	defer meta.Close()

	reg := core.NewServiceRegistry()
	c := core.New(core.CoreDeps{Tmux: tmux.NewFakeExecutor(), Registry: reg})
	mod := NewSessionModule(meta)
	require.NoError(t, mod.Init(c))

	svc, ok := reg.Get(HandoffLocksKey)
	require.True(t, ok, "HandoffLocks should be registered under %q", HandoffLocksKey)
	locks, ok := svc.(*HandoffLocks)
	require.True(t, ok, "registered value is a *HandoffLocks, got %T", svc)
	assert.True(t, locks.TryLock("abc"))
	assert.False(t, locks.TryLock("abc"), "the registered instance is a live lock")
	locks.Unlock("abc")
}
