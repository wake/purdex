package nex

import (
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCheckCallerDir(t *testing.T) {
	f := newCallersFixture(t, nil)
	mk := func(parts ...string) string {
		p := filepath.Join(parts...)
		require.NoError(t, os.MkdirAll(p, 0o755))
		return p
	}
	link := func(target string, parts ...string) string {
		p := filepath.Join(parts...)
		require.NoError(t, os.Symlink(target, p))
		return p
	}
	f.m.resolveRoots([]string{mk(f.root, "apps", "service")})
	chat := mk(f.root, "chat")
	outside := mk(t.TempDir(), "outside")
	file := filepath.Join(f.root, "file")
	require.NoError(t, os.WriteFile(file, nil, 0o600))

	for name, d := range map[string]string{
		"empty": "", "relative": "chat", "missing": filepath.Join(f.root, "no"), "a file": file,
		"the root": f.root, "a service root inside the root": f.serviceRoot, "outside": outside,
		"a sibling whose name starts like the root": mk(f.root + "-2"),
		"dot-dot out of the root":                   f.root + "/chat/../..",
		"a symlink out of the root":                 link(outside, f.root, "out"),
		"the data dir":                              f.dataDir,
		"inside the data dir":                       mk(f.dataDir, "nex", "x"),
		"holds the data dir":                        filepath.Dir(f.dataDir),
		"holds a service root":                      filepath.Join(f.root, "apps"),
	} {
		if got, err := f.m.checkCallerDir(d); err == nil {
			t.Errorf("%s: %q accepted as %q", name, d, got)
		}
	}

	real, err := filepath.EvalSymlinks(chat)
	require.NoError(t, err)
	for name, d := range map[string]string{
		"the directory": chat, "a trailing slash": chat + "/", "a symlink inside the root": link(chat, f.root, "alias"),
	} {
		got, err := f.m.checkCallerDir(d)
		assert.NoError(t, err, name)
		assert.Equal(t, real, got, name)
	}
}

// The data dir under another case of its name is still the data dir.
func TestCheckCallerDir_DataDirOtherCase(t *testing.T) {
	f := newCallersFixture(t, nil)
	other := filepath.Join(filepath.Dir(f.dataDir), "DATA")
	if _, err := os.Stat(other); err != nil {
		t.Skip("this volume tells the cases apart")
	}
	if got, err := f.m.checkCallerDir(other); err == nil {
		t.Errorf("accepted as %q", got)
	}
}

// The daemon and the engine keep what the config's paths led to when they started, whatever a symlink or the config says later.
func TestCheckCallerDir_BoundsOfTheStart(t *testing.T) {
	f := newCallersFixture(t, nil)
	elsewhere, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, os.Mkdir(filepath.Join(elsewhere, "x"), 0o755))
	for _, l := range []string{f.rootLink, f.dataLink} {
		require.NoError(t, os.Remove(l))
		require.NoError(t, os.Symlink(elsewhere, l))
	}
	f.m.core.Cfg.DataDir = elsewhere
	for name, d := range map[string]string{"the data dir in use": f.dataDir, "below the root's new target": filepath.Join(elsewhere, "x")} {
		if got, err := f.m.checkCallerDir(d); err == nil {
			t.Errorf("%s: accepted as %q", name, got)
		}
	}
	chat := filepath.Join(f.root, "chat")
	require.NoError(t, os.Mkdir(chat, 0o755))
	_, err = f.m.checkCallerDir(chat)
	assert.NoError(t, err, "below the root in use")

	var wg sync.WaitGroup
	for range 20 { // more at once than the pool keeps, so it opens new connections
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := f.m.callers.List()
			assert.NoError(t, err)
		}()
	}
	wg.Wait()
	_, err = os.Stat(filepath.Join(elsewhere, callersDBFile))
	assert.ErrorIs(t, err, os.ErrNotExist, "a new connection opened the database through the repointed symlink")
}

// The engine gets the roots already resolved, so it cannot find a root where a caller's directory was allowed.
func TestCallersRoots_SameAsTheEngine(t *testing.T) {
	f := newCallersFixture(t, nil)
	assert.Equal(t, []string{f.root}, f.assembled.opts.Config.RepoRoots)
	assert.Equal(t, []string{f.serviceRoot}, f.assembled.opts.Config.ServiceRoots)
	assert.Equal(t, []string{f.root, f.serviceRoot}, f.m.callersRoots)
}

// A root that appears between the two looks is a root to the engine alone, so nothing is accepted once one was missing.
func TestCheckCallerDir_RootMissingAtTheStart(t *testing.T) {
	f := newCallersFixture(t, nil)
	chat, late := filepath.Join(f.root, "chat"), filepath.Join(f.root, "late")
	require.NoError(t, os.Mkdir(chat, 0o755))
	_, err := f.m.checkCallerDir(chat)
	require.NoError(t, err)
	assert.Equal(t, []string{late}, f.m.resolveRoots([]string{late}), "handed on for the engine to refuse")
	require.NoError(t, os.Mkdir(late, 0o755))
	for _, d := range []string{late, chat} {
		_, err := f.m.checkCallerDir(d)
		assert.ErrorContains(t, err, "missing when the daemon started", d)
	}
}
