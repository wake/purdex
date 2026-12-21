package git

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/module/agent"
)

func liveIn(cwd string) fakePanes { return fakePanes{owners: []agent.PaneOwner{{Cwd: cwd}}} }

func fileURL(scope, root, rev, path string) string {
	return base + "file?" + url.Values{"scope": {scope}, "root": {root}, "rev": {rev}, "path": {path}}.Encode()
}

// askedStatus is a module whose conversation has asked for status once; it returns the module and the status's rev.
func askedStatus(t *testing.T, d string) (*Module, string) {
	m := newModule(liveIn(d), &fakeWorker{})
	rec := m.get(base + "status")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var rev string
	require.NoError(t, json.Unmarshal(jsonField(t, rec, "rev"), &rev))
	return m, rev
}

func TestHandlerFile_Success(t *testing.T) {
	d := repoWithChange(t)
	write(t, d, "bin", "a\x00")
	m, rev := askedStatus(t, d)
	rec := m.get(fileURL("uncommitted", d, rev, "a"))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"path":"a","kind":"text","original":"1\n","modified":"2\n"}`, rec.Body.String())
	rec = m.get(fileURL("uncommitted", d, rev, "bin"))
	assert.JSONEq(t, `{"path":"bin","kind":"binary"}`, rec.Body.String())
}

func TestHandlerFile_RootChangedAndStale(t *testing.T) {
	d := repoWithChange(t)
	write(t, d, "same", "1\n")
	commitAll(t, d, "y")
	write(t, d, ".gitignore", "secret\n")
	write(t, d, "secret", "s\n")
	write(t, d, "a", "3\n")
	m, rev := askedStatus(t, d)

	for _, p := range []string{"same", "secret", ".git/config", "../x", filepath.Join(d, "a"), "nope"} {
		rec := m.get(fileURL("uncommitted", d, rev, p))
		assert.Equal(t, 409, rec.Code, p)
		assert.Equal(t, "stale_rev", errCode(t, rec), p)
	}
	assert.Equal(t, "stale_rev", errCode(t, m.get(fileURL("uncommitted", d, "0000", "a"))))
	assert.Equal(t, "stale_rev", errCode(t, m.get(fileURL("base", d, rev, "a"))), "no status was asked for this scope")

	m.panes = liveIn(repoWithChange(t)) // the agent moved to another worktree
	rec := m.get(fileURL("uncommitted", d, rev, "a"))
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "root_changed", errCode(t, rec))
}

func TestHandlerFile_NoStatusAskedIsStale(t *testing.T) {
	d := repoWithChange(t)
	m := newModule(liveIn(d), &fakeWorker{})
	assert.Equal(t, "stale_rev", errCode(t, m.get(fileURL("uncommitted", d, "x", "a"))))
}

func TestHandlerFile_BadScopeBusyAndErrors(t *testing.T) {
	d := repoWithChange(t)
	m, rev := askedStatus(t, d)
	before := gitForks()
	assert.Equal(t, "bad_scope", errCode(t, m.get(fileURL("wat", d, rev, "a"))))
	assert.Equal(t, before, gitForks())
	assert.Equal(t, "session_not_live", errCode(t, newModule(fakePanes{}, &fakeWorker{}).get(fileURL("uncommitted", d, rev, "a"))))

	m.slotWait = 50 * time.Millisecond
	for range maxRequests {
		m.sem <- struct{}{}
	}
	assert.Equal(t, "busy", errCode(t, m.get(fileURL("uncommitted", d, rev, "a"))))
}

func TestHandlerFile_DeadlineCoversAllTheGitsAndStderrStaysInTheLog(t *testing.T) {
	d := repoWithChange(t)
	m, rev := askedStatus(t, d)
	m.r = slowGit(t, "0.15") // each git is quick enough, the request as a whole is not
	m.timeout = 400 * time.Millisecond
	rec := m.get(fileURL("uncommitted", d, rev, "a"))
	assert.Equal(t, 504, rec.Code, rec.Body.String())
	assert.Equal(t, "git_timeout", errCode(t, rec))

	m.timeout = reqDeadline
	m.r = fakeGit(t, `case "$*" in *cat-file*) echo SECRET-STDERR >&2; exit 5;; *) exec git "$@";; esac`)
	rec = m.get(fileURL("uncommitted", d, rev, "a"))
	assert.Equal(t, 500, rec.Code, rec.Body.String())
	assert.Equal(t, "git_failed", errCode(t, rec))
	assert.NotContains(t, rec.Body.String(), "SECRET")
}

func TestHandlerFile_UnreadableFileIsAnErrorNotAnEmptySide(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads anything")
	}
	d := repoWithChange(t)
	m, rev := askedStatus(t, d)
	require.NoError(t, os.Chmod(filepath.Join(d, "a"), 0))
	t.Cleanup(func() { os.Chmod(filepath.Join(d, "a"), 0o644) })
	assert.Equal(t, 500, m.get(fileURL("uncommitted", d, rev, "a")).Code)
}
