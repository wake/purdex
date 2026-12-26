package fs

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	gitignore "github.com/sabhiram/go-gitignore"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func postSearch(t *testing.T, m *FsModule, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	b, err := json.Marshal(body)
	require.NoError(t, err)
	w := httptest.NewRecorder()
	m.handleSearch(w, httptest.NewRequest("POST", "/api/fs/search", bytes.NewReader(b)))
	return w
}

func sessRoot() []map[string]any {
	return []map[string]any{{"kind": "session-cwd", "sessionCode": "sess1"}}
}

func TestTextSearchHandler_Validation(t *testing.T) {
	m, _ := setupSearchHandlerTest(t, t.TempDir())
	two := append(sessRoot(), sessRoot()...)
	cases := []struct {
		name string
		body map[string]any
	}{
		{"files no roots", map[string]any{"mode": "files"}},
		{"files two roots", map[string]any{"mode": "files", "roots": two}},
		{"content no text", map[string]any{"mode": "content", "roots": sessRoot(), "query": map[string]any{}}},
		{"content text too long", map[string]any{"mode": "content", "roots": sessRoot(), "query": map[string]any{"text": strings.Repeat("a", 257)}}},
		{"files excludeDirs", map[string]any{"mode": "files", "roots": sessRoot(), "filters": map[string]any{"excludeDirs": []string{"x"}}}},
		{"content excludeGlobs", map[string]any{"mode": "content", "roots": sessRoot(), "query": map[string]any{"text": "a"}, "filters": map[string]any{"excludeBasenameGlobs": []string{"*.x"}}}},
		{"unknown mode", map[string]any{"mode": "regex", "roots": sessRoot()}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := postSearch(t, m, c.body)
			assert.Equal(t, http.StatusBadRequest, w.Code, w.Body.String())
		})
	}
}

func TestTextSearchHandler_BasenameStillTakesExcludeFilters(t *testing.T) {
	m, _ := setupSearchHandlerTest(t, t.TempDir())
	w := postSearch(t, m, map[string]any{"mode": "basename", "roots": sessRoot(), "query": map[string]any{"basename": "x"},
		"filters": map[string]any{"excludeDirs": []string{"x"}}})
	assert.Equal(t, http.StatusOK, w.Code, w.Body.String())
}

func TestTextSearchHandler_FilesShape(t *testing.T) {
	dir := t.TempDir()
	m, _ := setupSearchHandlerTest(t, dir)
	w := postSearch(t, m, map[string]any{"mode": "files", "roots": sessRoot()})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var got struct {
		Root      string   `json:"root"`
		Files     []string `json:"files"`
		Truncated bool     `json:"truncated"`
	}
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &got))
	real, _ := filepath.EvalSymlinks(dir)
	assert.Equal(t, real, got.Root)
	assert.JSONEq(t, `[]`, mustJSON(t, got.Files), "files must be [] not null")
	assert.False(t, got.Truncated)
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
}

func writeFile(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o755))
	require.NoError(t, os.WriteFile(p, []byte(content), 0o644))
}

// forEachEngine runs fn once with the Go walk forced and once with ripgrep (skipped when the host has none).
func forEachEngine(t *testing.T, fn func(t *testing.T, m *FsModule)) {
	t.Helper()
	t.Run("go", func(t *testing.T) {
		m := New()
		m.rgPath = func() (string, error) { return "", errRgStart }
		fn(t, m)
	})
	t.Run("rg", func(t *testing.T) {
		if _, err := lookRg(); err != nil {
			t.Skip("rg not installed")
		}
		fn(t, New())
	})
}

func filesFixture(t *testing.T) string {
	root := t.TempDir()
	writeFile(t, root, "src/a.ts", "x")
	writeFile(t, root, "b.md", "x")
	writeFile(t, root, "node_modules/x.js", "x")
	writeFile(t, root, ".git/config", "x")
	writeFile(t, root, "debug.log", "x")
	writeFile(t, root, "ignored/i.txt", "x")
	writeFile(t, root, ".hidden/a.txt", "x")
	writeFile(t, root, ".gitignore", "ignored/\n")
	return root
}

func TestSearchFiles(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := filesFixture(t)
		ctx := t.Context()
		got, trunc := m.searchFiles(ctx, textSearch{root: root, max: 100, respectGI: true, gi: mustGI(t, root, true)})
		assert.False(t, trunc)
		assert.ElementsMatch(t, []string{"src/a.ts", "b.md", ".hidden/a.txt", ".gitignore"}, got)

		got, _ = m.searchFiles(ctx, textSearch{root: root, max: 100})
		assert.Contains(t, got, "ignored/i.txt")
		assert.NotContains(t, got, "node_modules/x.js")
		assert.NotContains(t, got, "debug.log")

		got, trunc = m.searchFiles(ctx, textSearch{root: root, max: 3})
		assert.Len(t, got, 3)
		assert.True(t, trunc)
	})
}

func mustGI(t *testing.T, root string, respect bool) *gitignore.GitIgnore {
	t.Helper()
	gi, err := rootGitignore(root, respect)
	require.NoError(t, err)
	return gi
}
