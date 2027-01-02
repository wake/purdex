package jobexec

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/wwd/worker/ident"
	"github.com/wake/purdex/internal/wwd/worker/runner"
)

// What a failed install prints goes to the origin in the error of the job. The output is made up, and no module is downloaded: the stub
// stands in for the program. The try that ends the job (Rejected) carries the same text, which the origin keeps.
func TestTheErrorOfAFailedInstallCarriesNoCredential(t *testing.T) {
	const said = "fatal: unable to access 'https://fakeuser:fake-do-not-leak@example.invalid/x.git/': 403"
	for name, prepare := range map[string]func(t *testing.T) func() error{
		"go mod download": func(t *testing.T) func() error {
			r := newGoRig(t)
			stub := "#!/bin/sh\ncase \"$1\" in\n  version) echo go version go1.26.0 darwin/arm64;;\n  mod) echo \"" + said + "\" >&2; exit 1;;\nesac\n"
			require.NoError(t, os.WriteFile(filepath.Join(r.bin, "go"), []byte(stub), 0o755))
			repo, sha := goRepo(t, "module x\n\ngo 1.26\n")
			e := r.exec(t, repo, sha)
			return func() error {
				j := job("golint")
				ref := ident.Ref{Source: "mlab", ID: j.ID}
				ws, err := e.Materialize(t.Context(), ref, j, claimID)
				require.NoError(t, err)
				defer ws.Cleanup()
				_, err = e.Prepare(t.Context(), ref, j, ws)
				return err
			}
		},
		"pnpm install": func(t *testing.T) func() error {
			r := newDepsRig(t)
			stub := "#!/bin/sh\ncase \"$1\" in\n  --version) echo 9.0.0;;\n  install) echo \"" + said + "\" >&2; exit 1;;\nesac\n"
			require.NoError(t, os.WriteFile(filepath.Join(r.tools.bin, "pnpm"), []byte(stub), 0o755))
			n := 0
			return func() error { n++; _, err := r.prepare(t, r.e, fmt.Sprintf("j_%d", n)); return err }
		},
	} {
		t.Run(name, func(t *testing.T) {
			try := prepare(t)
			for i := 1; i <= depsFailLimit; i++ {
				err := try()
				require.Error(t, err)
				assert.NotContains(t, err.Error(), "fake-do-not-leak", "try %d", i)
				assert.Contains(t, err.Error(), "@example.invalid/x.git/': 403", "try %d: what went wrong is still told", i)
				if i == depsFailLimit {
					var rej *runner.Rejected
					require.ErrorAs(t, err, &rej)
				}
			}
		})
	}
}

// The mask comes before the cut: a cut inside a URL would leave its password without the scheme that gives it away.
func TestInstallTailMasksBeforeItCuts(t *testing.T) {
	after := "@example.invalid/" + strings.Repeat("x-", 185)
	got := installTail([]byte("https://fakeuser:fake-do-not-leak" + after))
	assert.NotContains(t, got, "do-not-leak")
	assert.Contains(t, got, after)
}
