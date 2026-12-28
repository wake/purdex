package session

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
	"github.com/wake/purdex/internal/tmux/control"
)

// ctlExecutor is a fake executor that reports a control connection (or none, as a typed nil).
type ctlExecutor struct {
	*tmux.FakeExecutor
	conn *control.Conn
}

func (e ctlExecutor) Control() *control.Conn { return e.conn }

func initWith(t *testing.T, ex tmux.Executor) *SessionModule {
	t.Helper()
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { meta.Close() })
	mod := NewSessionModule(meta)
	require.NoError(t, mod.Init(core.New(core.CoreDeps{Tmux: ex, Registry: core.NewServiceRegistry()})))
	return mod
}

func TestInitTakesControlFromExecutor(t *testing.T) {
	conn := control.New(control.Options{})
	mod := initWith(t, ctlExecutor{tmux.NewFakeExecutor(), conn})
	require.NotNil(t, mod.ctl)
	assert.Same(t, conn, mod.ctl)
}

// A nil *Conn must not become a non-nil interface (the watcher would call methods on nil).
func TestInitNilControlStaysNil(t *testing.T) {
	assert.True(t, initWith(t, ctlExecutor{tmux.NewFakeExecutor(), nil}).ctl == nil, "typed nil leaked into the interface")
	assert.True(t, initWith(t, tmux.NewFakeExecutor()).ctl == nil, "executor without Control")
}
