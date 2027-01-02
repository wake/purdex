package git

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/module/agent"
)

type testLogin map[string]any

func loginJSON(l ...testLogin) string {
	if l == nil {
		l = []testLogin{}
	}
	b, _ := json.Marshal(l)
	return string(b)
}

// giteaLogin is a row of `tea logins ls`; every cell of tea's JSON table is a string.
func giteaLogin(name, url, sshHost, def string) testLogin {
	return testLogin{"name": name, "url": url, "ssh_host": sshHost, "user": "someone", "default": def}
}

// giteaModule is reviewModule with a gitea origin and a fake tea; gh is one that must never run.
func giteaModule(t *testing.T, origin string, steps ...step) (*Module, string, string, *clock) {
	t.Helper()
	d := newRepo(t)
	write(t, d, "a", "1\n")
	commitAll(t, d, "x")
	gitIn(t, d, "remote", "add", "origin", origin)
	bin, teaDir := fakeGH(t, steps...)
	m := newModule(fakePanes{owners: []agent.PaneOwner{{Cwd: d}}}, &fakeWorker{})
	m.tea.bin = bin
	m.gh.bin = filepath.Join(t.TempDir(), "no-gh")
	clk := &clock{t: time.Unix(1_000_000, 0)}
	m.now = clk.now
	return m, d, teaDir, clk
}

func TestGiteaLogin_Matching(t *testing.T) {
	const base = "https://git.example.invalid"
	one := loginJSON(giteaLogin("work", base+"/", "ssh.example.invalid", "false"))
	cases := []struct {
		name, origin, list string
		want               teaLogin // zero: not supported
	}{
		{"https", base + "/o/r.git", one, teaLogin{name: "work", base: base}},
		{"https, case and the default port", "https://Git.Example.Invalid:443/o/r", one, teaLogin{name: "work", base: base}},
		{"https, another port", "https://git.example.invalid:8443/o/r", one, teaLogin{}},
		{"https, the login's port", "https://git.example.invalid:8443/o/r", loginJSON(giteaLogin("p", base+":8443", "", "false")), teaLogin{name: "p", base: base + ":8443"}},
		{"https does not go by ssh_host", "https://ssh.example.invalid/o/r", one, teaLogin{}},
		{"scp by ssh_host", "git@ssh.example.invalid:o/r.git", one, teaLogin{name: "work", base: base}},
		{"ssh by the url's host, any port", "ssh://git@GIT.example.invalid:2222/o/r", one, teaLogin{name: "work", base: base}},
		{"ssh_host with a port", "git@ssh.example.invalid:o/r", loginJSON(giteaLogin("w", base, "SSH.example.invalid:2222", "false")), teaLogin{name: "w", base: base}},
		{"a login under a path", "git@git.example.invalid:o/r", loginJSON(giteaLogin("sub", base+"/git/", "", "false")), teaLogin{name: "sub", base: base + "/git"}},
		{"https, a login under a path is another site", base + "/o/r", loginJSON(giteaLogin("sub", base+"/git", "", "true")), teaLogin{}},
		{"https, the login at the root and one under a path", base + "/o/r", loginJSON(giteaLogin("sub", base+"/git", "", "true"), giteaLogin("root", base, "", "false")), teaLogin{name: "root", base: base}},
		{"accounts of one url: the default one", base + "/o/r", loginJSON(giteaLogin("a", base, "", "false"), giteaLogin("b", "https://GIT.example.invalid:443", "", "true")), teaLogin{name: "b", base: base}},
		{"accounts of one url, a boolean default", base + "/o/r", loginJSON(giteaLogin("a", base, "", "false"), testLogin{"name": "b", "url": base, "default": true}), teaLogin{name: "b", base: base}},
		{"accounts of one url, no default: the first", base + "/o/r", loginJSON(giteaLogin("a", base, "", "false"), giteaLogin("b", base, "", "false")), teaLogin{name: "a", base: base}},
		{"two urls match: no guess", "git@git.example.invalid:o/r", loginJSON(giteaLogin("a", base, "", "true"), giteaLogin("b", base+":8443", "", "false")), teaLogin{}},
		{"an http login does not count", base + "/o/r", loginJSON(giteaLogin("a", "http://git.example.invalid", "git.example.invalid", "true")), teaLogin{}},
		{"no match", "https://gitlab.example/o/r", one, teaLogin{}},
		{"no login at all", base + "/o/r", "[]", teaLogin{}},
		{"bad json", base + "/o/r", "not json", teaLogin{}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m, d, teaDir, _ := giteaModule(t, c.origin, step{out: c.list})
			ri, err := m.locate(context.Background(), d)
			if c.want == (teaLogin{}) {
				assert.ErrorIs(t, err, errRemoteUnsupported)
			} else {
				require.NoError(t, err)
				assert.Equal(t, "gitea", ri.provider)
				assert.Equal(t, c.want, teaLogin{name: ri.login.name, base: ri.login.base})
			}
			assert.Equal(t, "logins\nls\n--output\njson\n", readFile(t, teaDir, "args.1"))
		})
	}
	t.Run("the address as tea has it is kept for the call", func(t *testing.T) { // tea compares hosts letter by letter, port included
		m, d, teaDir, _ := giteaModule(t, base+"/o/r", step{out: loginJSON(giteaLogin("w", "https://GIT.example.invalid:443/", "", "true"))}, okJSON([]giteaPR{}), okJSON([]giteaPR{}))
		_, err := m.review(context.Background(), d)
		require.NoError(t, err)
		assert.Contains(t, readFile(t, teaDir, "args.2"), "\nhttps://GIT.example.invalid:443/api/v1/repos/o/r/pulls?")
	})
	t.Run("a failed list is no login", func(t *testing.T) {
		m, d, _, _ := giteaModule(t, base+"/o/r", step{out: one, code: 1})
		_, err := m.locate(context.Background(), d)
		assert.ErrorIs(t, err, errRemoteUnsupported)
	})
	t.Run("no tea", func(t *testing.T) {
		m, d, _, _ := giteaModule(t, base+"/o/r")
		m.tea.bin = filepath.Join(t.TempDir(), "nope")
		rec := asAdmin(m, context.Background())
		assert.Equal(t, 404, rec.Code)
		assert.Equal(t, "remote_unsupported", errCode(t, rec))
		m.tea.bin, m.tea.probe = "", []string{}
		t.Setenv("PATH", filepath.Dir(gitPath(t))) // git stays, tea is not there
		m.tea.loginsTill = time.Time{}
		_, err := m.locate(context.Background(), d)
		assert.ErrorIs(t, err, errRemoteUnsupported)
	})
}

func gitPath(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	p, err := lookCLI("git", "", nil)
	require.NoError(t, err)
	require.NoError(t, os.Symlink(p, filepath.Join(dir, "git")))
	return filepath.Join(dir, "git")
}

func TestGiteaLogin_EnvAndDir(t *testing.T) {
	t.Setenv("GITEA_TOKEN", "FAKE-TOKEN-do-not-leak")
	t.Setenv("GITEA_SERVER_URL", "https://evil.example.invalid")
	m, d, teaDir, _ := giteaModule(t, "https://git.example.invalid/o/r", step{out: "[]"})
	_, _ = m.locate(context.Background(), d)
	env := "\n" + readFile(t, teaDir, "env.1")
	assert.NotContains(t, env, "\nGITEA_")
	assert.Contains(t, env, "\nNO_COLOR=1\n")
	assert.Equal(t, "/\n", readFile(t, teaDir, "pwd.1"))
}

func TestGiteaLogin_TheListIsReadOnceInSixtySeconds(t *testing.T) {
	list := loginJSON(giteaLogin("work", "https://git.example.invalid", "", "true"))
	m, d, teaDir, clk := giteaModule(t, "https://git.example.invalid/o/r", step{out: list}, step{out: list})
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := m.locate(context.Background(), d)
			assert.NoError(t, err)
		}()
	}
	wg.Wait()
	clk.add(59 * time.Second)
	_, err := m.locate(context.Background(), d)
	require.NoError(t, err)
	assert.Equal(t, 1, execs(t, teaDir))
	m.gate.limited("https://git.example.invalid", time.Hour) // reading the list reaches no server: a pause does not stop it
	clk.add(2 * time.Second)
	_, err = m.locate(context.Background(), d)
	require.NoError(t, err, "expired under the pause: read again")
	assert.Equal(t, 2, execs(t, teaDir))
}

func TestGiteaLogin_GitHubNeverAsksTea(t *testing.T) {
	m, d, teaDir, _ := giteaModule(t, "git@github.com:o/r.git")
	ri, err := m.locate(context.Background(), d)
	require.NoError(t, err)
	assert.Equal(t, "github", ri.provider)
	assert.Equal(t, 0, execs(t, teaDir))
}

// Until the Gitea feedback exists nothing but the login list may run for it, whatever the branch and its pull request.
func TestFeedback_GiteaIsNotSupportedYet(t *testing.T) {
	m, d, teaDir, _ := giteaModule(t, "https://git.example.invalid/o/r", step{out: loginJSON(giteaLogin("work", "https://git.example.invalid", "", "true"))})
	check := func(rec *httptest.ResponseRecorder) {
		assert.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "remote_unsupported", errCode(t, rec))
	}
	check(askFeedback(m, context.Background()))
	gitIn(t, d, "checkout", "-q", "--detach")
	check(askFeedback(m, context.Background()))
	assert.Equal(t, 1, execs(t, teaDir))
}
