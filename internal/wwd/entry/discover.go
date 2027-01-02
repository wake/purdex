package entry

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/wake/purdex/internal/wwd/manifest"
	"github.com/wake/purdex/internal/wwd/submit"
)

// errBroken: a manifest is there and does not read.
var errBroken = errors.New("the manifest does not read")

// findManifest is the manifest `pdx test` would use in cwd, the one at the top of the git repository, and that directory spelled as in
// cwd (git follows links: /var is /private/var). Any error means there is nothing to rewrite to.
func findManifest(cwd string) (root string, m *manifest.Manifest, err error) {
	m, top, err := submit.WorkingManifest(context.Background(), cwd, "")
	if err != nil {
		if top != "" && !errors.Is(err, submit.ErrNoManifest) {
			err = fmt.Errorf("%w: %v", errBroken, err)
		}
		return "", nil, err
	}
	want, err := os.Stat(top)
	if err != nil {
		return "", nil, err
	}
	for dir := filepath.Clean(cwd); ; dir = filepath.Dir(dir) {
		if st, err := os.Stat(dir); err == nil && os.SameFile(st, want) {
			return dir, m, nil
		}
		if dir == filepath.Dir(dir) {
			return "", nil, fmt.Errorf("%s is a link into %s", cwd, top)
		}
	}
}
