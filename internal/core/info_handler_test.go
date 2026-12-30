package core

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wake/purdex/internal/buildinfo"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

func TestHealthEndpoint(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})

	req := httptest.NewRequest("GET", "/api/health", nil)
	rec := httptest.NewRecorder()
	c.HandleHealth(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)
	assert.Equal(t, true, body["ok"])
	assert.NotContains(t, body, "tmux", "health should not expose tmux status")
}

func TestHandleHealth_CarriesBuildIdentity(t *testing.T) {
	oldH, oldV := buildinfo.Hash, buildinfo.Version
	t.Cleanup(func() { buildinfo.Hash, buildinfo.Version = oldH, oldV })
	buildinfo.Hash, buildinfo.Version = "abc1234", "9.9.9"

	c := New(CoreDeps{Config: &config.Config{}})

	req := httptest.NewRequest("GET", "/api/health", nil)
	rec := httptest.NewRecorder()
	c.HandleHealth(rec, req)

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)
	if body["ok"] != true || body["mode"] != "normal" {
		t.Fatalf("existing fields regressed: %v", body)
	}
	if body["hash"] != "abc1234" || body["version"] != "9.9.9" {
		t.Fatalf("health = %v, want hash abc1234 / version 9.9.9", body)
	}
}

func TestReadyEndpointWithTmuxTrue(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	c.TmuxAliveFunc = func() bool { return true }

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/ready", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)
	assert.Equal(t, true, body["tmux"])
}

func TestReadyEndpointWithTmuxFalse(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	c.TmuxAliveFunc = func() bool { return false }

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/ready", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)
	assert.Equal(t, false, body["tmux"])
}

func TestReadyEndpointWithoutTmuxFunc(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/ready", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)
	assert.Equal(t, false, body["tmux"])
}

func TestInfoEndpoint(t *testing.T) {
	oldV := buildinfo.Version
	t.Cleanup(func() { buildinfo.Version = oldV })
	buildinfo.Version = "sentinel-9.9.9"

	fakeTmux := tmux.NewFakeExecutor()

	c := New(CoreDeps{
		Config: &config.Config{HostID: "test-host:abc123"},
		Tmux:   fakeTmux,
	})

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/info", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))

	var body map[string]any
	err := json.NewDecoder(rec.Body).Decode(&body)
	require.NoError(t, err)

	// Must contain expected fields
	assert.Equal(t, "test-host:abc123", body["host_id"])
	assert.Contains(t, body, "tmux_instance")
	assert.Equal(t, buildinfo.Version, body["purdex_version"])
	assert.Contains(t, body, "tmux_version")
	assert.NotEmpty(t, body["os"])
	assert.NotEmpty(t, body["arch"])
}

// stubModule is a minimal core.Module used to simulate the nex module
// being mounted, without pulling in the real internal/module/nex package
// (which would create an import cycle: nex depends on core).
type stubModule struct{ name string }

func (m *stubModule) Name() string                  { return m.name }
func (m *stubModule) Dependencies() []string        { return nil }
func (m *stubModule) Init(*Core) error              { return nil }
func (m *stubModule) RegisterRoutes(*http.ServeMux) {}
func (m *stubModule) Start(context.Context) error   { return nil }
func (m *stubModule) Stop(context.Context) error    { return nil }

func TestInfoEndpoint_NexConfiguredAndMounted(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true}}})
	c.AddModule(&stubModule{name: "nex"})

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/info", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))

	nex, ok := body["nex"].(map[string]any)
	require.True(t, ok, "nex field should be an object, got %v (%T)", body["nex"], body["nex"])
	assert.Equal(t, true, nex["configured"])
	assert.Equal(t, true, nex["mounted"])
}

func TestInfoEndpoint_NexConfiguredButNotMounted(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true}}})
	// No modules added: registerServeModules would have failed to mount it,
	// or startup hasn't reached that point yet.

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/info", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))

	nex, ok := body["nex"].(map[string]any)
	require.True(t, ok, "nex field should be an object, got %v (%T)", body["nex"], body["nex"])
	assert.Equal(t, true, nex["configured"])
	assert.Equal(t, false, nex["mounted"])
	assert.Equal(t, false, nex["ready"])
	assert.Equal(t, "", nex["init_error"])
	assert.Nil(t, nex["effective"])
}

func TestInfoEndpoint_NexNotConfiguredAndNotMounted(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: false}}})

	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)

	req := httptest.NewRequest("GET", "/api/info", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))

	nex, ok := body["nex"].(map[string]any)
	require.True(t, ok, "nex field should be an object, got %v (%T)", body["nex"], body["nex"])
	assert.Equal(t, false, nex["configured"])
	assert.Equal(t, false, nex["mounted"])
}

// statusStubModule extends stubModule with the StatusReporter interface, so
// tests can simulate the nex module publishing runtime facts through
// GET /api/info without importing internal/module/nex (import cycle).
type statusStubModule struct {
	stubModule
	status map[string]any
}

func (m *statusStubModule) Status() map[string]any { return m.status }

func TestInfoEndpoint_NexStatusFields(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true}}})
	c.AddModule(&statusStubModule{
		stubModule: stubModule{name: "nex"},
		status: map[string]any{
			"ready": false, "init_error": "nex: init: assembling engine: boom",
			"effective": nil,
		},
	})
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/info", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	nex := body["nex"].(map[string]any)
	assert.Equal(t, true, nex["configured"])
	assert.Equal(t, true, nex["mounted"])
	assert.Equal(t, false, nex["ready"])
	assert.Equal(t, "nex: init: assembling engine: boom", nex["init_error"])
	assert.Nil(t, nex["effective"])
}

func TestInfoEndpoint_NexMountedWithoutStatusReporter(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true}}})
	c.AddModule(&stubModule{name: "nex"})
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/info", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	nex := body["nex"].(map[string]any)
	assert.Equal(t, true, nex["ready"])
	assert.Equal(t, "", nex["init_error"])
	assert.Nil(t, nex["effective"])
}

// getInfoNex issues GET /api/info against c and returns its nex object.
func getInfoNex(t *testing.T, c *Core) map[string]any {
	t.Helper()
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/info", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	nex, ok := body["nex"].(map[string]any)
	require.True(t, ok, "nex field should be an object, got %v", body["nex"])
	return nex
}

// putConfig issues PUT /api/config with body against c and requires 200.
func putConfig(t *testing.T, c *Core, body string) {
	t.Helper()
	rec := httptest.NewRecorder()
	c.handlePutConfig(rec, httptest.NewRequest("PUT", "/api/config", strings.NewReader(body)))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

func TestInfoEndpoint_NexRestartRequired(t *testing.T) {
	root := t.TempDir()
	bootNex := func() config.NexConfig {
		// nil lists, as a TOML without those keys decodes.
		return config.NexConfig{Enabled: true, RepoRoots: []string{root}}
	}

	t.Run("unchanged config reports false", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: bootNex()}})
		assert.Equal(t, false, getInfoNex(t, c)["restart_required"])
	})

	t.Run("PUT changing path_prepend reports true", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: bootNex()}})
		putConfig(t, c, fmt.Sprintf(`{"nex":{"enabled":true,"repo_roots":[%q],"path_prepend":["/opt/homebrew/bin"]}}`, root))
		assert.Equal(t, true, getInfoNex(t, c)["restart_required"])
	})

	t.Run("PUT with identical content using [] where boot had nil reports false", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: bootNex()}})
		putConfig(t, c, fmt.Sprintf(`{"nex":{"enabled":true,"repo_roots":[%q],"service_roots":[],"path_prepend":[]}}`, root))
		assert.Equal(t, false, getInfoNex(t, c)["restart_required"])
	})

	// [nex.peer] is part of the assembled engine (peer mailbox spec §6), so
	// a change to it alone needs a restart like any other [nex] key.
	peerBoot := func() config.NexConfig {
		n := bootNex()
		n.Peer = config.NexPeerConfig{Enabled: true}
		return n
	}
	peerPut := func(peer string) string {
		return fmt.Sprintf(`{"nex":{"enabled":true,"repo_roots":[%q],"peer":%s}}`, root, peer)
	}

	t.Run("PUT changing only peer.enabled reports true", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: peerBoot()}})
		putConfig(t, c, peerPut(`{"enabled":false,"max_pending":0,"wake_template":"","reply_line":""}`))
		assert.Equal(t, true, getInfoNex(t, c)["restart_required"])
	})

	t.Run("PUT changing only peer.max_pending reports true", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: peerBoot()}})
		putConfig(t, c, peerPut(`{"enabled":true,"max_pending":8,"wake_template":"","reply_line":""}`))
		assert.Equal(t, true, getInfoNex(t, c)["restart_required"])
	})

	t.Run("PUT with an identical peer section reports false", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: peerBoot()}})
		putConfig(t, c, peerPut(`{"enabled":true,"max_pending":0,"wake_template":"","reply_line":""}`))
		assert.Equal(t, false, getInfoNex(t, c)["restart_required"])
	})

	t.Run("disabled at boot then PUT enabling reports true", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: false}}})
		assert.Equal(t, false, getInfoNex(t, c)["restart_required"])
		putConfig(t, c, fmt.Sprintf(`{"nex":{"enabled":true,"repo_roots":[%q]}}`, root))
		assert.Equal(t, true, getInfoNex(t, c)["restart_required"])
	})
}

// TestInfoEndpoint_NexConfiguredIsBootValue: `configured` is whether nex
// was enabled when the daemon booted (spec §4.4.2); a saved-but-unapplied
// change only shows up as restart_required.
func TestInfoEndpoint_NexConfiguredIsBootValue(t *testing.T) {
	root := t.TempDir()

	t.Run("enabled at boot then PUT disabling stays configured", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true, RepoRoots: []string{root}}}})
		putConfig(t, c, fmt.Sprintf(`{"nex":{"enabled":false,"repo_roots":[%q]}}`, root))
		nex := getInfoNex(t, c)
		assert.Equal(t, true, nex["configured"])
		assert.Equal(t, true, nex["restart_required"])
	})

	t.Run("disabled at boot then PUT enabling stays unconfigured", func(t *testing.T) {
		c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: false}}})
		putConfig(t, c, fmt.Sprintf(`{"nex":{"enabled":true,"repo_roots":[%q]}}`, root))
		nex := getInfoNex(t, c)
		assert.Equal(t, false, nex["configured"])
		assert.Equal(t, true, nex["restart_required"])
	})
}

func TestInfoEndpoint_ReporterCannotOverrideCoreNexFields(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{Nex: config.NexConfig{Enabled: true}}})
	c.AddModule(&statusStubModule{
		stubModule: stubModule{name: "nex"},
		status: map[string]any{
			"configured": false, "mounted": false, "restart_required": true,
			"ready": true,
		},
	})
	nex := getInfoNex(t, c)
	assert.Equal(t, true, nex["configured"])
	assert.Equal(t, true, nex["mounted"])
	assert.Equal(t, false, nex["restart_required"])
	assert.Equal(t, true, nex["ready"], "reporter-owned keys still come through")
}

func TestHandleHealth_CarriesBootID(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	rec := httptest.NewRecorder()
	c.HandleHealth(rec, httptest.NewRequest("GET", "/api/health", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	assert.Equal(t, c.BootID, body["boot_id"])
}

// `pdx start` tells its own child's answer from another daemon's on the same address by the pid (#959).
// Mutation gate: drop the field → red.
func TestHandleHealth_CarriesThePid(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	rec := httptest.NewRecorder()
	c.HandleHealth(rec, httptest.NewRequest("GET", "/api/health", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	assert.Equal(t, float64(os.Getpid()), body["pid"])
}

// capabilities is how a client gates features per host instead of comparing
// purdex_version strings; the order is part of the contract (stable output).
func TestHandleInfo_Capabilities(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	rec := httptest.NewRecorder()
	c.handleInfo(rec, httptest.NewRequest("GET", "/api/info", nil))
	var body map[string]any
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
	assert.Equal(t, []any{"transcript.v1", "terminal.mirror.v1", "conversations.scope.v1", "relay.unattended.v1", "team.name.v1", "team.tasks.v1", "team.label.v1", "conversations.v1", "team.adopt.v1", "team.session_roots.v1", "team.max_members.v1", "team.edit.v1", "conversations.submit.v1", "session.launch.v1", "team.ask_chat.v1", "session.read_sync.v1", "team.person.v1", "relay.half.v1", "team.decision_log.v1", "team.max_members.v2", "team.lead_name.v1", "team.compaction.v1", "git.status.v1", "git.file.v1", "git.review.v1", "git.review.feedback.v1", "fs.tree.v1", "fs.search.v2", "loopback.tunnel.v1"}, body["capabilities"])
	// the unattended quota pause is gone: its two capability names are no longer announced (a client that gates on them stops calling the routes)
	assert.NotContains(t, body["capabilities"], "team.pause.v1")
	assert.NotContains(t, body["capabilities"], "relay.unanswered.v1")
	// the member pool is gone, so the quota name is no longer announced (iOS shows its quota block only on it); roots live under their own name
	assert.NotContains(t, body["capabilities"], "team.relay_quota.v1")
	// the lead name is announced under the name the CLI gates on (pdx relay person --lead-name / --card)
	assert.Contains(t, body["capabilities"], team.CapabilityLeadName)
}

func TestHandleInfo_LastShutdown(t *testing.T) {
	c := New(CoreDeps{Config: &config.Config{}})
	get := func() map[string]any {
		rec := httptest.NewRecorder()
		c.handleInfo(rec, httptest.NewRequest("GET", "/api/info", nil))
		var body map[string]any
		require.NoError(t, json.NewDecoder(rec.Body).Decode(&body))
		return body
	}
	assert.Nil(t, get()["last_shutdown"])

	c.LastShutdown = &ShutdownReport{At: time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC), Errors: []string{"close modules: x"}}
	ls := get()["last_shutdown"].(map[string]any)
	assert.Equal(t, c.BootID, ls["boot_id"])
	assert.Equal(t, []any{"close modules: x"}, ls["errors"])
	assert.Equal(t, "2026-10-06T12:00:00Z", ls["at"])
}

func tmuxVersionForks() int64 {
	for _, s := range execstat.Tags() {
		if s.Name == "core.tmux-version" {
			return s.Total
		}
	}
	return 0
}

func TestGetTmuxVersion_CachedPerInstance(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/tmux", []byte("#!/bin/sh\necho 'tmux 9.9'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	tmuxVersionCache.mu.Lock()
	tmuxVersionCache.instance = ""
	tmuxVersionCache.mu.Unlock()

	base := tmuxVersionForks()
	for i := 0; i < 3; i++ {
		assert.Equal(t, "tmux 9.9", getTmuxVersion("i1"))
	}
	assert.Equal(t, base+1, tmuxVersionForks(), "same instance reads once")
	getTmuxVersion("i2")
	assert.Equal(t, base+2, tmuxVersionForks(), "a new instance re-reads")
	getTmuxVersion("")
	getTmuxVersion("")
	assert.Equal(t, base+4, tmuxVersionForks(), "an empty instance is never cached")
}

func TestInfoEndpoint_TmuxVersionCachedAcrossRequests(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/tmux", []byte("#!/bin/sh\necho 'tmux 9.9'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	config.SetTmuxInstanceSource(func() string { return "inst-info" })
	t.Cleanup(func() { config.SetTmuxInstanceSource(nil) })

	c := New(CoreDeps{Config: &config.Config{HostID: "h:1"}, Tmux: tmux.NewFakeExecutor()})
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	get := func() {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/info", nil))
		require.Equal(t, 200, rec.Code)
	}
	get() // may be the first read for this instance
	base := tmuxVersionForks()
	get()
	get()
	assert.Equal(t, base, tmuxVersionForks())
}
