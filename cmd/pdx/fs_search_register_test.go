package main

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
)

// /api/info advertises fs.search.v2 and the real mux answers mode "files" (a missing session is a 400, not the old unsupported-mode 400).
func TestFsSearchV2_RegisteredInTheRealDaemon(t *testing.T) {
	c, _ := realDaemonMux(t)
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil).Body.String()
	assert.Contains(t, info, `"fs.search.v2"`)

	body := map[string]any{"mode": "files", "roots": []map[string]any{{"kind": "session-cwd", "sessionCode": "nope"}}}
	w := callWith(t, c, http.MethodPost, "/api/fs/search", "t", body)
	assert.Equal(t, http.StatusBadRequest, w.Code)
	assert.NotContains(t, w.Body.String(), "unsupported mode")
	assert.Contains(t, w.Body.String(), "session")
}
