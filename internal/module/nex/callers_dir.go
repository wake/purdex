package nex

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// resolveRoots resolves the [nex] roots once, for the engine and for the callers' directories: were each to resolve them, a symlink
// repointed in between could make a directory a root to one and an ordinary directory to the other. A root that is not there is
// handed on as it is, for the engine to refuse; should it appear before the engine looks, no caller's directory is accepted.
func (m *Module) resolveRoots(roots []string) []string {
	out := slices.Clone(roots)
	for i, r := range roots {
		root, err := filepath.EvalSymlinks(r)
		if err != nil {
			m.callersRootMissing = true
			continue
		}
		out[i] = root
		m.callersRoots = append(m.callersRoots, root)
	}
	return out
}

// checkCallerDir resolves a directory asked for a caller and refuses one a caller must not have (caller token spec §4.2): it has
// to exist, be below a [nex] root without being one, and be apart from the daemon's data dir. The overlap with other callers is
// the store's to check. The errors are for the admin who asked.
func (m *Module) checkCallerDir(raw string) (string, error) {
	if !filepath.IsAbs(raw) {
		return "", errors.New("dir must be an absolute path")
	}
	dir, err := filepath.EvalSymlinks(raw)
	if err != nil || !m.isDir(dir) {
		return "", errors.New("dir must be an existing directory")
	}
	if m.callersRootMissing {
		return "", errors.New("a configured root was missing when the daemon started; restart it once the root is there")
	}
	below := false
	for _, root := range m.callersRoots {
		if callerdb.Within(root, dir) && callerdb.Within(dir, root) {
			return "", errors.New("dir must not be a repo or service root itself")
		}
		// by name, as Nexen compares them: a directory reached by another case of the root would be registered and then refused at every
		// delegation
		below = below || strings.HasPrefix(dir, root+"/")
	}
	if !below {
		return "", errors.New("dir must be below one of the repo or service roots")
	}
	if callerdb.Within(dir, m.callersDataDir) || callerdb.Within(m.callersDataDir, dir) {
		return "", errors.New("dir must be apart from the daemon's data directory")
	}
	return dir, nil
}
