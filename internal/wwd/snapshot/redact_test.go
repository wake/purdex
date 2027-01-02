package snapshot

import (
	"net/http"
	"net/http/httptest"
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

// An origin from before it masked git's words answers with them as they came; the worker writes what an origin said to its own log.
func TestWhatAnOldOriginSaysIsMasked(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "snapshot: fatal: unable to access 'https://fakeuser:fake-do-not-leak@example.invalid/x.git/': 403", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)
	_, err := NewClient(srv.URL, "t").Tar(t.Context(), "j_1", wire.NewClaimID())
	var oe *OriginError
	require.ErrorAs(t, err, &oe)
	assert.Equal(t, "snapshot: fatal: unable to access 'https://[redacted]@example.invalid/x.git/': 403", oe.Body)
}

// An answer that broke off, or is longer than is read, may end inside a URL, before the @ that tells its password apart: the last word goes.
func TestTheWordAnOriginsAnswerBreaksOffInIsDropped(t *testing.T) {
	for name, c := range map[string]struct{ said, length, want string }{
		"the connection broke": {"snapshot: fatal: https://fakeuser:fake-do-not-leak", "500", "snapshot: fatal:"},
		"too long":             {"snapshot: " + strings.Repeat("y", 4<<10-40) + " https://fakeuser:fake-do-not-leak@example.invalid/", "", "snapshot: " + strings.Repeat("y", 4<<10-40)},
	} {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if c.length != "" {
					w.Header().Set("Content-Length", c.length)
				}
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(c.said))
			}))
			t.Cleanup(srv.Close)
			_, err := NewClient(srv.URL, "t").Tar(t.Context(), "j_1", wire.NewClaimID())
			var oe *OriginError
			require.ErrorAs(t, err, &oe)
			assert.True(t, oe.Body == c.want, "ends in %q", oe.Body[max(0, len(oe.Body)-40):])
		})
	}
}

// An answer that says what to do next is followed even when the connection broke right after it.
func TestAWholeInstructionOfABrokenAnswerIsFollowed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "500")
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"error":"have_unknown"}`))
	}))
	t.Cleanup(srv.Close)
	_, err := NewClient(srv.URL, "t").Bundle(t.Context(), "j_1", wire.NewClaimID(), strings.Repeat("a1", 20))
	assert.ErrorIs(t, err, ErrHaveUnknown)
}
