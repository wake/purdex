package quota

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	fakeClientID     = "fake-client-id.example"
	fakeClientSecret = "fake-client-secret"
	clientJS         = `var OAUTH_CLIENT_ID = "` + fakeClientID + `";
const OAUTH_CLIENT_SECRET = '` + fakeClientSecret + `';`
)

// npmLayout builds <root>/lib/node_modules/@google/gemini-cli and <root>/bin/gemini pointing into it; it returns the package dir and the bin.
func npmLayout(t *testing.T, root string) (pkg, bin string) {
	t.Helper()
	pkg = filepath.Join(root, "lib", "node_modules", "@google", "gemini-cli")
	writeFile(t, filepath.Join(pkg, "package.json"), `{"name":"@google/gemini-cli"}`)
	writeFile(t, filepath.Join(pkg, "bundle", "gemini.js"), "// entry")
	bin = filepath.Join(root, "bin", "gemini")
	require.NoError(t, os.MkdirAll(filepath.Dir(bin), 0o755))
	require.NoError(t, os.Symlink(filepath.Join(pkg, "bundle", "gemini.js"), bin))
	return pkg, bin
}

func TestFindGeminiClientLayouts(t *testing.T) {
	core := filepath.Join("gemini-cli-core", "dist", "src", "code_assist", "oauth2.js")
	for name, put := range map[string]func(pkg string){
		"bundle chunk": func(pkg string) { writeFile(t, filepath.Join(pkg, "bundle", "chunk-A.js"), "x;"+clientJS+";y") },
		"nested core":  func(pkg string) { writeFile(t, filepath.Join(pkg, "node_modules", "@google", core), clientJS) },
		"sibling core": func(pkg string) { writeFile(t, filepath.Join(filepath.Dir(pkg), core), clientJS) },
		"bundle, no gap": func(pkg string) {
			writeFile(t, filepath.Join(pkg, "bundle", "c.js"), `OAUTH_CLIENT_ID="`+fakeClientID+`",OAUTH_CLIENT_SECRET="`+fakeClientSecret+`"`)
		},
	} {
		pkg, bin := npmLayout(t, t.TempDir())
		put(pkg)
		id, secret, ok := geminiClientFrom([]string{bin})
		require.True(t, ok, name)
		assert.Equal(t, fakeClientID, id, name)
		assert.Equal(t, fakeClientSecret, secret, name)
	}
}

func TestFindGeminiClientNotFound(t *testing.T) {
	// both constants must sit in one file
	pkg, bin := npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), `OAUTH_CLIENT_ID = "`+fakeClientID+`"`)
	writeFile(t, filepath.Join(pkg, "bundle", "b.js"), `OAUTH_CLIENT_SECRET = "`+fakeClientSecret+`"`)
	_, _, ok := geminiClientFrom([]string{bin})
	assert.False(t, ok)

	// another package of that name
	pkg, bin = npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "package.json"), `{"name":"something-else"}`)
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), clientJS)
	_, _, ok = geminiClientFrom([]string{bin})
	assert.False(t, ok)

	// the package is more than 8 levels above the real file
	pkg, _ = npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), clientJS)
	deep := filepath.Join(pkg, "1", "2", "3", "4", "5", "6", "7", "8", "9", "gemini.js")
	writeFile(t, deep, "")
	_, _, ok = geminiClientFrom([]string{deep})
	assert.False(t, ok)

	// a file over 32 MiB is skipped, and the next candidate still gets its turn
	pkg, bin = npmLayout(t, t.TempDir())
	big := filepath.Join(pkg, "bundle", "big.js")
	writeFile(t, big, clientJS)
	require.NoError(t, os.Truncate(big, 33<<20))
	_, _, ok = geminiClientFrom([]string{bin})
	assert.False(t, ok)
	pkg2, bin2 := npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg2, "bundle", "a.js"), clientJS)
	_, _, ok = geminiClientFrom([]string{filepath.Join(t.TempDir(), "missing"), bin, bin2})
	assert.True(t, ok)

	_, _, ok = geminiClientFrom(nil)
	assert.False(t, ok)
}

func TestGeminiCandidates(t *testing.T) {
	home, onPath := t.TempDir(), t.TempDir()
	nvm := filepath.Join(home, ".nvm", "versions", "node", "v24.1.0", "bin", "gemini")
	local := filepath.Join(home, ".local", "bin", "gemini")
	writeFile(t, nvm, "")
	writeFile(t, local, "")
	writeFile(t, filepath.Join(onPath, "gemini"), "")
	require.NoError(t, os.Chmod(filepath.Join(onPath, "gemini"), 0o755))
	t.Setenv("PATH", onPath)
	got := geminiCandidates(home)
	assert.Contains(t, got, filepath.Join(onPath, "gemini"))
	assert.Contains(t, got, nvm)
	assert.Contains(t, got, local)
	assert.Contains(t, got, "/opt/homebrew/bin/gemini")
}

// What is found by walking a tree the daemon does not own (#4077 R2).
func TestFindGeminiClientOddFiles(t *testing.T) {
	// two clients in one file: nothing pairs an id with its secret, so the file is passed over; one client written twice is one client
	pkg, bin := npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), `OAUTH_CLIENT_ID="id-a";OAUTH_CLIENT_ID="id-b";OAUTH_CLIENT_SECRET="s-b";OAUTH_CLIENT_SECRET="s-a"`)
	_, _, ok := geminiClientFrom([]string{bin})
	assert.False(t, ok)
	writeFile(t, filepath.Join(pkg, "bundle", "b.js"), clientJS+";"+clientJS)
	id, secret, ok := geminiClientFrom([]string{bin})
	require.True(t, ok)
	assert.Equal(t, [2]string{fakeClientID, fakeClientSecret}, [2]string{id, secret})

	// a package.json too large to be one is not read as one
	pkg, bin = npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), clientJS)
	writeFile(t, filepath.Join(pkg, "package.json"), `{"name":"@google/gemini-cli","pad":"`+strings.Repeat("a", 2<<20)+`"}`)
	_, _, ok = geminiClientFrom([]string{bin})
	assert.False(t, ok)

	// a pipe named package.json on the way up is not waited on, and the package above it is still found
	pkg, bin = npmLayout(t, t.TempDir())
	writeFile(t, filepath.Join(pkg, "bundle", "a.js"), clientJS)
	require.NoError(t, syscall.Mkfifo(filepath.Join(pkg, "bundle", "package.json"), 0o600))
	done := make(chan bool, 1)
	go func() { _, _, ok := geminiClientFrom([]string{bin}); done <- ok }()
	select {
	case ok := <-done:
		assert.True(t, ok)
	case <-time.After(5 * time.Second):
		t.Fatal("waited on a pipe named package.json")
	}
}
