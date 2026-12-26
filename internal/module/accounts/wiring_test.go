package accounts

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/accounts"
)

func TestInit_RegistersTheStoreAsTheSessionEnvSource(t *testing.T) {
	e := newEnv(t, nil)
	svc, ok := e.m.core.Registry.Get(accounts.EnvKey)
	require.True(t, ok)
	_, ok = svc.(accounts.EnvSource)
	assert.True(t, ok)
}

func TestCreate_Announces(t *testing.T) {
	e := newEnv(t, nil)
	create(t, e, "claude")
	assert.Contains(t, strings.Join(e.events(), "\n"), `"accounts.changed"`)
}
