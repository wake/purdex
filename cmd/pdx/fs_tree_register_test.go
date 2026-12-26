package main

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
)

// The file tree's four routes exist on the real daemon's mux, and /api/info advertises them.
func TestFsTree_RegisteredInTheRealDaemon(t *testing.T) {
	c, mux := realDaemonMux(t)
	for _, p := range []string{"POST /api/fs/tree/list", "POST /api/fs/tree/create", "POST /api/fs/tree/rename", "POST /api/fs/tree/delete"} {
		_, got := mux.Handler(requestFor(p))
		assert.Equal(t, p, got)
	}
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil).Body.String()
	assert.Contains(t, info, `"fs.tree.v1"`)
}
