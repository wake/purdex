package snapshot

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/wwd/wire"
)

// What git prints when it fails crosses to the other host both ways: in the origin's answer, and in the worker's release. The output is
// made up: a stub stands in for git.
func TestGitsWordsCarryNoCredential(t *testing.T) {
	sha := strings.Repeat("a1", 20)
	bin := t.TempDir()
	stub := "#!/bin/sh\ncase \"$*\" in\n  *rev-parse*) echo " + sha + ";;\n  *cat-file*) ;;\n" +
		"  *) echo \"fatal: unable to access 'https://fakeuser:fake-do-not-leak@example.invalid/x.git/': 403\" >&2; exit 128;;\nesac\n"
	require.NoError(t, os.WriteFile(filepath.Join(bin, "git"), []byte(stub), 0o755))
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	check := func(t *testing.T, said string) {
		t.Helper()
		assert.NotContains(t, said, "fake-do-not-leak")
		assert.Contains(t, said, "@example.invalid/x.git/': 403", "what went wrong is still told")
	}

	t.Run("the error of a git command", func(t *testing.T) {
		_, err := git(t.Context(), "test", t.TempDir(), "fetch", "origin")
		require.Error(t, err)
		check(t, err.Error())
	})
	claim := wire.NewClaimID()
	srv := serve(t, &fakeSource{claimID: claim, ref: Ref{RepoDir: t.TempDir(), Commit: sha, Base: sha}})
	for name, query := range map[string]string{"a bundle": "format=bundle&have=" + sha, "a tar": "format=tar"} {
		t.Run(name, func(t *testing.T) {
			code, body := get(t, srv, "j_1", "claim_id="+claim+"&"+query)
			require.Equal(t, http.StatusInternalServerError, code)
			check(t, string(body))
		})
	}
}
