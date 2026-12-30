package main

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The quota module is mounted for real (Init opens quota.db in the data dir): /api/info announces quota.v1 and the route is
// mounted (admin token only; not on the phone allow-list). The route itself is not called: it would read the real home's account file.
func TestRegisterServeModules_QuotaAnnounced(t *testing.T) {
	c, mux := realDaemonMux(t)
	rec := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var info struct {
		Capabilities []string `json:"capabilities"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &info))
	assert.Contains(t, info.Capabilities, "quota.v1")
	_, pattern := mux.Handler(requestFor("GET /api/quota"))
	assert.Equal(t, "GET /api/quota", pattern)
}

// The accounts module is mounted for real: accounts.v1 is announced and the four routes are registered.
func TestRegisterServeModules_AccountsAnnounced(t *testing.T) {
	c, mux := realDaemonMux(t)
	rec := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
	var info struct {
		Capabilities []string `json:"capabilities"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &info))
	assert.Contains(t, info.Capabilities, "accounts.v1")
	assert.Contains(t, info.Capabilities, "accounts.session.v1")
	for _, p := range []string{"GET /api/accounts", "POST /api/accounts", "PUT /api/accounts/selection", "DELETE /api/accounts/{provider}/{id}", "GET /api/accounts/conversation/{session_id}"} {
		_, got := mux.Handler(requestFor(p))
		assert.Equal(t, p, got)
	}
}
