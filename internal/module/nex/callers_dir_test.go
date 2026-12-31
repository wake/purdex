package nex

import (
	"os"
	"path/filepath"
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

// Cfg is rewritten under its own lock while requests run; the directory in use is the one from the start.
func TestCheckCallerDir_DataDirOfTheStart(t *testing.T) {
	f := newCallersFixture(t, nil)
	f.m.core.Cfg.DataDir = t.TempDir()
	if got, err := f.m.checkCallerDir(f.dataDir); err == nil {
		t.Errorf("accepted as %q", got)
	}
}
