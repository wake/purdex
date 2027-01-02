package git

import (
	"bytes"
	"context"
	"log"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestParseRemote(t *testing.T) {
	cases := []struct {
		name, url, host, owner, repo string
		ok                           bool
	}{
		{"scp", "git@github.com:o/r.git", "github.com", "o", "r", true},
		{"scp no suffix", "git@github.com:o/r", "github.com", "o", "r", true},
		{"ssh", "ssh://git@github.com/o/r.git", "github.com", "o", "r", true},
		{"ssh port", "ssh://git@github.com:22/o/r", "github.com", "o", "r", true},
		{"https", "https://github.com/o/r.git", "github.com", "o", "r", true},
		{"https credentials", "https://FAKE-TOKEN-do-not-leak:x@GitHub.com/o/r", "github.com", "o", "r", true},
		{"https token only", "https://FAKE-TOKEN-do-not-leak@github.com/o/r", "github.com", "o", "r", true},
		{"dots in names", "https://github.com/o.x/r.y-z_1", "github.com", "o.x", "r.y-z_1", true},
		{"other host", "https://gitlab.example/o/r", "gitlab.example", "o", "r", true},
		{"dash owner", "git@github.com:-o/r", "", "", "", false},
		{"dash repo", "https://github.com/o/-r", "", "", "", false},
		{"extra segment", "https://github.com/o/r/tree", "", "", "", false},
		{"one segment", "https://github.com/o", "", "", "", false},
		{"bad chars", "https://github.com/o/r%20x", "", "", "", false},
		{"empty", "", "", "", "", false},
		{"local path", "/srv/git/r.git", "", "", "", false},
		{"local path with a colon", "srv/git:o/r", "", "", "", false},
		{"http", "http://github.com/o/r", "", "", "", false},
		{"file", "file:///srv/o/r", "", "", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ri, ok := parseRemote(c.url)
			assert.Equal(t, c.ok, ok)
			assert.Equal(t, [3]string{c.host, c.owner, c.repo}, [3]string{ri.host, ri.owner, ri.repo})
		})
	}
}

func remoteOf(t *testing.T, d string) (remoteInfo, error) {
	t.Helper()
	rp, err := runner{}.openRepo(context.Background(), d)
	require.NoError(t, err)
	return runner{}.remote(context.Background(), rp)
}

func TestRemote_OriginAndBranch(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")

	_, err := remoteOf(t, d)
	assert.ErrorIs(t, err, errNoRemote, "no origin")

	gitIn(t, d, "remote", "add", "origin", "https://FAKE-TOKEN-do-not-leak@github.com/o/r.git")
	got, err := remoteOf(t, d)
	require.NoError(t, err)
	assert.Equal(t, remoteInfo{host: "github.com", owner: "o", repo: "r", branch: "main", scheme: "https"}, got)

	gitIn(t, d, "checkout", "-q", "--detach")
	got, err = remoteOf(t, d)
	require.NoError(t, err)
	assert.Equal(t, "", got.branch, "detached")

	gitIn(t, d, "remote", "set-url", "origin", "https://gitlab.example/o/r")
	got, err = remoteOf(t, d)
	require.NoError(t, err)
	assert.Equal(t, "gitlab.example", got.host, "the caller decides whether the host is supported")
}

func TestRemote_InsteadOfAndNoLeakInError(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	gitIn(t, d, "remote", "add", "origin", "gh:o/r")
	gitIn(t, d, "config", "url.https://github.com/.insteadOf", "gh:")
	got, err := remoteOf(t, d)
	require.NoError(t, err)
	assert.Equal(t, "github.com/o/r", got.host+"/"+got.owner+"/"+got.repo)

	gitIn(t, d, "remote", "set-url", "origin", "https://FAKE-TOKEN-do-not-leak@github.com/o/r/x/y")
	_, err = remoteOf(t, d)
	require.ErrorIs(t, err, errNoRemote)
	assert.NotContains(t, err.Error(), "FAKE-TOKEN")
}

func TestRemote_NoOriginInLog(t *testing.T) {
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	gitIn(t, d, "remote", "add", "origin", "https://FAKE-TOKEN-do-not-leak@github.com/o/r")
	_, err := remoteOf(t, d)
	require.NoError(t, err)
	gitIn(t, d, "remote", "set-url", "origin", "https://FAKE-TOKEN-do-not-leak@github.com/o/r/x/y")
	_, err = remoteOf(t, d)
	require.ErrorIs(t, err, errNoRemote)
	gitIn(t, d, "remote", "remove", "origin")
	_, err = remoteOf(t, d)
	assert.ErrorIs(t, err, errNoRemote)
	assert.NotContains(t, buf.String(), "FAKE-TOKEN")
	assert.Contains(t, buf.String(), "[git] remote: exit", "that it failed is still logged")
}

// What git says may hold origin's address: `remote get-url` under transfer.credentialsInUrl=die, any other one under trace2.configParams
// (the filter query exits 1 on most repos). Both print it with only the password hidden, and a token often sits in the user name.
func TestRun_WhatAFailedGitSaidIsNotLogged(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	r := fakeGit(t, `echo "fatal: URL 'https://FAKE-TOKEN-do-not-leak:<redacted>@git.example.invalid/o/r' uses plaintext credentials" >&2
case "$*" in *get-regexp*) exit 1;; esac
exit 128`)

	_, err := r.remote(context.Background(), &repo{root: t.TempDir()})
	require.ErrorIs(t, err, errNoRemote)
	env, err := r.localFilterEnv(context.Background(), t.TempDir())
	require.NoError(t, err, "exit 1 is still no filter")
	assert.Empty(t, env)

	assert.NotContains(t, buf.String(), "FAKE-TOKEN")
	assert.NotContains(t, buf.String(), "git.example.invalid")
	assert.Contains(t, buf.String(), "[git] remote: exit 128")
	assert.Contains(t, buf.String(), "[git] config: exit 1")
}
