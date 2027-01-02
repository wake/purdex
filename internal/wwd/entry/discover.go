package entry

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/wake/purdex/internal/wwd/manifest"
	"github.com/wake/purdex/internal/wwd/submit"
)

// errBroken: the manifest is there and does not read, or git did not start to look for it.
var errBroken = errors.New("the manifest does not read")

// findManifest is the manifest `pdx test` would use in cwd, the one at the top of the git repository, and that directory spelled as in
// cwd (git follows links: /var is /private/var). Any error means there is nothing to rewrite to.
func findManifest(cwd string) (root string, m *manifest.Manifest, err error) {
	m, top, err := submit.WorkingManifest(context.Background(), cwd, "")
	if err != nil {
		var exit *exec.ExitError // git ran and found no repository; any other error without a top is a git that did not start
		if !errors.Is(err, submit.ErrNoManifest) && (top != "" || !errors.As(err, &exit)) {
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
			root = dir // the outermost one: a link in the repository to its own root is a link on the way, not the root (#4698)
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	if root == "" {
		return "", nil, fmt.Errorf("%s is a link into %s", cwd, top)
	}
	return root, m, nil
}
