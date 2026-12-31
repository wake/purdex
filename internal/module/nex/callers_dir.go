package nex

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// resolveCallerBounds resolves the roots and the data dir once, at Init, as the engine does with its roots and as the open
// databases are fixed by then: a symlink repointed while the daemon runs changes neither.
func (m *Module) resolveCallerBounds(dataDir string) {
	for _, r := range slices.Concat(m.expanded.RepoRoots, m.expanded.ServiceRoots) {
		if root, err := filepath.EvalSymlinks(r); err == nil { // a root that is not there holds nothing
			m.callersRoots = append(m.callersRoots, root)
		}
	}
	m.callersDataDir, _ = filepath.EvalSymlinks(dataDir) // "" when it cannot be resolved: then no directory is accepted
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
	if m.callersDataDir == "" {
		return "", errors.New("the daemon's data directory could not be resolved when it started")
	}
	if callerdb.Within(dir, m.callersDataDir) || callerdb.Within(m.callersDataDir, dir) {
		return "", errors.New("dir must be apart from the daemon's data directory")
	}
	return dir, nil
}
