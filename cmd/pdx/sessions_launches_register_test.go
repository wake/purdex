package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
)

// P1 T4: with the real modules registered into a real core, /api/info announces sessions.launches.v1 only once the session
// module has initialised (a fake module would announce whatever the test told it to).
func TestRegisterServeModules_AnnouncesSessionsLaunches(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir(), Token: "t"}})
	require.NoError(t, registerServeModules(c, nil, nil))
	caps := func() []string {
		info := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
		require.Equal(t, http.StatusOK, info.Code)
		var body struct{ Capabilities []string }
		require.NoError(t, json.Unmarshal(info.Body.Bytes(), &body))
		return body.Capabilities
	}
	assert.NotContains(t, caps(), "sessions.launches.v1", "not before the module has initialised")
	require.NoError(t, c.InitModules())
	assert.Contains(t, caps(), "sessions.launches.v1")
}

// The route takes the admin token only: a device token (a phone's) is refused by the daemon's own outer chain with 403
// device_forbidden before the handler; the admin reaches the handler (which answers its own 400 for an empty body).
func TestDeviceScope_SessionsLaunchesIsAdminOnly(t *testing.T) {
	c, _ := realDaemonMux(t)
	_, tok := mintAndUse(t, c, "00000000-0000-4000-8000-00000000000b", "p_0123456789ab")
	rec := callWith(t, c, http.MethodPost, "/api/sessions/launches", tok, map[string]any{})
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.True(t, strings.Contains(rec.Body.String(), "device_forbidden"), rec.Body.String())

	admin := callWith(t, c, http.MethodPost, "/api/sessions/launches", "t", map[string]any{})
	assert.Equal(t, http.StatusBadRequest, admin.Code, admin.Body.String())
	assert.NotContains(t, admin.Body.String(), "device_forbidden")
}
