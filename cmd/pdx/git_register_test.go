package main

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
)

// The real daemon registers the git module: both routes are its own (an admin reaches the handler, which refuses the unknown
// session), /api/info announces git.status.v1, and no device-token route reaches them (device_scope_test lists them as forbidden).
func TestGitModule_RegisteredInTheRealDaemon(t *testing.T) {
	c, mux := realDaemonMux(t)
	for _, p := range []string{"GET /api/conversations/{provider}/{session_id}/git/status", "GET /api/conversations/{provider}/{session_id}/git/worktrees", "GET /api/conversations/{provider}/{session_id}/git/file", "GET /api/conversations/{provider}/{session_id}/git/review", "GET /api/conversations/{provider}/{session_id}/git/review/feedback"} {
		_, got := mux.Handler(requestFor(p))
		assert.Equal(t, p, got)
	}
	rec := callWith(t, c, http.MethodGet, "/api/conversations/claude/01234567-89ab-4cde-8f01-234567890abc/git/status", "t", nil)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Contains(t, rec.Body.String(), "session_not_live")
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil).Body.String()
	assert.Contains(t, info, `"git.status.v1"`)
	assert.Contains(t, info, `"git.file.v1"`)
	assert.Contains(t, info, `"git.review.v1"`)
	assert.Contains(t, info, `"git.review.feedback.v1"`)
}
