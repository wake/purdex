package fs

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	gitignore "github.com/sabhiram/go-gitignore"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func postSearch(t *testing.T, m *FsModule, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	return postSearchCtx(t, context.Background(), m, body)
}

func postSearchCtx(t *testing.T, ctx context.Context, m *FsModule, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	b, err := json.Marshal(body)
	require.NoError(t, err)
	w := httptest.NewRecorder()
	m.handleSearch(w, httptest.NewRequest("POST", "/api/fs/search", bytes.NewReader(b)).WithContext(ctx))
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

// A session cwd that is not a git checkout still has its .gitignore honoured (rg needs --no-require-git for that).
func TestSearchFiles_GitignoreWithoutGitDir(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		writeFile(t, root, "keep.txt", "x")
		writeFile(t, root, "ignored/i.txt", "x")
		writeFile(t, root, ".gitignore", "ignored/\n")
		got, _ := m.searchFiles(t.Context(), textSearch{root: root, max: 100, respectGI: true, gi: mustGI(t, root, true)})
		assert.ElementsMatch(t, []string{"keep.txt", ".gitignore"}, got)
	})
}

func mustGI(t *testing.T, root string, respect bool) *gitignore.GitIgnore {
	t.Helper()
	gi, err := rootGitignore(root, respect)
	require.NoError(t, err)
	return gi
}

func contentFixture(t *testing.T) string {
	root := t.TempDir()
	writeFile(t, root, "zh.txt", "第一行\n中文abc\n")
	writeFile(t, root, "emoji.txt", "😀abc\n")
	writeFile(t, root, "case.txt", "Hello World\n")
	writeFile(t, root, "dash.txt", "use -e flag\nrun --files now\n")
	writeFile(t, root, "twice.txt", "foo and foo again\n")
	writeFile(t, root, "bin.dat", "needle\x00binary")
	writeFile(t, root, "big.txt", "needle\n"+strings.Repeat("x", 2<<20))
	writeFile(t, root, "long.txt", strings.Repeat("a", 2999)+"needle"+strings.Repeat("b", 2000)+"\n")
	writeFile(t, root, "huge.txt", "needle"+strings.Repeat("y", 1<<20)+"\nneedle ok\n")
	writeFile(t, root, "node_modules/n.js", "needle\n")
	return root
}

func findContent(ms []contentMatch, path string) *contentMatch {
	for i := range ms {
		if ms[i].Path == path {
			return &ms[i]
		}
	}
	return nil
}

func TestSearchContent(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := contentFixture(t)
		run := func(q string, cs bool, max int) ([]contentMatch, bool) {
			return m.searchContent(t.Context(), textSearch{root: root, query: q, caseSensitive: cs, max: max})
		}

		ms, _ := run("abc", false, 100)
		zh := findContent(ms, "zh.txt")
		require.NotNil(t, zh)
		assert.Equal(t, contentMatch{Path: "zh.txt", Line: 2, Column: 3, Preview: "中文abc"}, *zh)
		assert.Equal(t, 3, findContent(ms, "emoji.txt").Column, "emoji is two UTF-16 units")

		ms, _ = run("hello", false, 100)
		assert.NotNil(t, findContent(ms, "case.txt"))
		ms, _ = run("hello", true, 100)
		assert.Nil(t, findContent(ms, "case.txt"))
		ms, _ = run("Hello", true, 100)
		assert.NotNil(t, findContent(ms, "case.txt"))

		ms, _ = run("-e", false, 100)
		d := findContent(ms, "dash.txt")
		require.NotNil(t, d)
		assert.Equal(t, 1, d.Line)
		assert.Equal(t, 5, d.Column)
		ms, _ = run("--files", false, 100)
		d = findContent(ms, "dash.txt")
		require.NotNil(t, d)
		assert.Equal(t, 2, d.Line)

		ms, _ = run("foo", false, 100)
		n := 0
		for _, x := range ms {
			if x.Path == "twice.txt" {
				n++
			}
		}
		assert.Equal(t, 1, n, "one hit per line")

		ms, _ = run("needle", false, 100)
		assert.Nil(t, findContent(ms, "bin.dat"))
		assert.Nil(t, findContent(ms, "big.txt"))
		assert.Nil(t, findContent(ms, "node_modules/n.js"))
		l := findContent(ms, "long.txt")
		require.NotNil(t, l)
		assert.Equal(t, 3000, l.Column)
		assert.Contains(t, l.Preview, "needle")
		assert.LessOrEqual(t, len([]rune(l.Preview)), 240)
		// A line over 1 MiB only fits in a file over 1 MiB, which both engines skip whole.
		assert.Nil(t, findContent(ms, "huge.txt"))

		ms, trunc := run("a", false, 2)
		assert.Len(t, ms, 2)
		assert.True(t, trunc)
	})
}

func TestReadLine_DropsOverLongLineAndKeepsGoing(t *testing.T) {
	br := bufio.NewReaderSize(strings.NewReader("ab\n"+strings.Repeat("x", 200)+"\ncd\r\nlast"), 16)
	var got []string
	for {
		b, long, err := readLine(br, 100)
		if err != nil {
			break
		}
		if long {
			got = append(got, "<long>")
			continue
		}
		got = append(got, string(b))
	}
	assert.Equal(t, []string{"ab", "<long>", "cd", "last"}, got)
}

// fakeRg writes an executable that ignores its arguments and runs body.
func fakeRg(t *testing.T, body string) func() (string, error) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "rg")
	require.NoError(t, os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755))
	return func() (string, error) { return p, nil }
}

func TestSearch_UsesRgWhenAvailable(t *testing.T) {
	root := t.TempDir()
	m := New()
	m.rgPath = fakeRg(t, `printf 'from-rg.txt\000'`)
	got, _ := m.searchFiles(t.Context(), textSearch{root: root, max: 10})
	assert.Equal(t, []string{"from-rg.txt"}, got)

	m.rgPath = fakeRg(t, `printf '{"type":"match","data":{"path":{"text":"a.txt"},"lines":{"text":"zz hit\\n"},"line_number":7,"submatches":[{"start":3}]}}\n{"type":"summary","data":{}}\n'`)
	ms, _ := m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 10})
	assert.Equal(t, []contentMatch{{Path: "a.txt", Line: 7, Column: 4, Preview: "zz hit"}}, ms)
}

func TestSearch_FallsBackToGoWhenRgCannotStart(t *testing.T) {
	root := filesFixture(t)
	for name, f := range map[string]func() (string, error){
		"lookup fails": func() (string, error) { return "", errRgStart },
		"missing file": func() (string, error) { return "/nonexistent/rg", nil },
	} {
		t.Run(name, func(t *testing.T) {
			m := New()
			m.rgPath = f
			got, _ := m.searchFiles(t.Context(), textSearch{root: root, max: 100})
			assert.Contains(t, got, "src/a.ts")
		})
	}
}

func TestSearch_GoEngineCancelledContextIsTruncated(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	root := filesFixture(t)
	_, trunc := goFiles(ctx, textSearch{root: root, max: 100})
	assert.True(t, trunc)
	_, trunc = goContent(ctx, textSearch{root: root, query: "x", max: 100})
	assert.True(t, trunc)
}

// hangingRg is a fake rg that prints one path and then hangs, and a context whose deadline arrives once that path is printed.
// #4176: a deadline on the clock also has to cover the start of the fake rg's shell, and on a loaded host that took longer than the
// 300 ms these tests gave it, so the deadline came first and there was nothing to keep. The fake rg leaves a mark after its printf:
// by then the path is in the pipe, where the kill cannot lose it.
func hangingRg(t *testing.T) (func() (string, error), *deadlineOnCue) {
	t.Helper()
	mark := filepath.Join(t.TempDir(), "printed")
	c := &deadlineOnCue{Context: t.Context(), done: make(chan struct{})}
	go func() {
		defer close(c.done)
		for {
			if _, err := os.Stat(mark); err == nil {
				c.at = time.Now()
				return
			}
			select {
			case <-t.Context().Done():
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
	}()
	return fakeRg(t, `printf 'first.txt\000'; : > '`+mark+`'; exec sleep 30`), c
}

// deadlineOnCue ends the way a context ends at its deadline, when done is closed. at is when the mark was seen: read it after done.
type deadlineOnCue struct {
	context.Context
	done chan struct{}
	at   time.Time
}

func (c *deadlineOnCue) Done() <-chan struct{} { return c.done }

func (c *deadlineOnCue) Err() error {
	select {
	case <-c.done:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

func TestSearch_RgEngineDeadlineKeepsWhatItHad(t *testing.T) {
	m := New()
	rg, ctx := hangingRg(t)
	m.rgPath = rg
	got, trunc := m.searchFiles(ctx, textSearch{root: t.TempDir(), max: 10})
	assert.Equal(t, []string{"first.txt"}, got)
	assert.True(t, trunc)
	select {
	case <-ctx.Done():
		// counted from the deadline, so that a slow start of the fake rg is not taken for a rg that was waited for
		assert.Less(t, time.Since(ctx.at), 5*time.Second, "the slow rg must be killed, not waited for")
	default:
		t.Error("the fake rg left no mark, so the deadline never came")
	}
}

// What the search keeps at its deadline. That limits.timeoutMs is that deadline is the next test's to show.
func TestTextSearchHandler_DeadlineAnswers200Truncated(t *testing.T) {
	m, _ := setupSearchHandlerTest(t, t.TempDir())
	rg, ctx := hangingRg(t)
	m.rgPath = rg
	w := postSearchCtx(t, ctx, m, map[string]any{"mode": "files", "roots": sessRoot()})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Contains(t, w.Body.String(), `"truncated":true`)
	assert.Contains(t, w.Body.String(), `first.txt`)
}

// limits.timeoutMs is the deadline of the search itself, not only of the session lookup before it: a rg that never answers is cut off
// by it, before the default would have. This fake rg prints nothing, so how fast it starts changes nothing here (#4176).
func TestTextSearchHandler_TimeoutMsCutsOffTheSearch(t *testing.T) {
	m, _ := setupSearchHandlerTest(t, t.TempDir())
	m.rgPath = fakeRg(t, `exec sleep 30`)
	start := time.Now()
	w := postSearch(t, m, map[string]any{"mode": "files", "roots": sessRoot(), "limits": map[string]any{"timeoutMs": 1000}})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assert.Contains(t, w.Body.String(), `"truncated":true`)
	// the second that was asked for and room for a loaded host: any longer and it is a deadline of the daemon's own choosing (the default is 10 s)
	assert.Less(t, time.Since(start), 5*time.Second, "cut off by limits.timeoutMs, not by a deadline of the daemon's own")
}

func TestTextSearchHandler_DeadlineInSessionLookupKeepsTheErrorCode(t *testing.T) {
	meta, err := store.OpenMeta(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { meta.Close() })
	fake := tmux.NewFakeExecutor()
	fake.AddSession("dev", t.TempDir())
	sessions := session.NewSessionModule(meta)
	require.NoError(t, sessions.Init(core.New(core.CoreDeps{Tmux: fake, Registry: core.NewServiceRegistry()})))
	fake.SetReadHook(tmux.BlockReadsUntil(make(chan struct{}), nil))
	code, err := session.EncodeSessionID("$0")
	require.NoError(t, err)

	m := newTestFsModule(t, sessions)
	w := postSearch(t, m, map[string]any{"mode": "files", "limits": map[string]any{"timeoutMs": 100},
		"roots": []map[string]any{{"kind": "session-cwd", "sessionCode": code}}})
	assert.Equal(t, http.StatusBadRequest, w.Code, "nothing was searched, so there is no partial answer: %s", w.Body.String())
	assert.Contains(t, w.Body.String(), "session lookup failed")
}

// A hit count equal to the cap may have more behind it, so it is reported as possibly incomplete.
func TestSearch_ExactlyMaxResultsIsTruncated(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		for _, n := range []string{"a.txt", "b.txt", "c.txt"} {
			writeFile(t, root, n, "hit\n")
		}
		fs, trunc := m.searchFiles(t.Context(), textSearch{root: root, max: 3})
		assert.Len(t, fs, 3)
		assert.True(t, trunc, "files")
		ms, trunc := m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 3})
		assert.Len(t, ms, 3)
		assert.True(t, trunc, "content")
		_, trunc = m.searchFiles(t.Context(), textSearch{root: root, max: 4})
		assert.False(t, trunc)
	})
}

// Whatever could be read is still returned; the folder that could not be read makes the answer possibly incomplete.
func TestSearch_UnreadableEntryIsTruncated(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads everything")
	}
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		writeFile(t, root, "ok.txt", "hit\n")
		writeFile(t, root, "locked/in.txt", "hit\n")
		require.NoError(t, os.Chmod(filepath.Join(root, "locked"), 0))
		t.Cleanup(func() { _ = os.Chmod(filepath.Join(root, "locked"), 0o755) })

		fs, trunc := m.searchFiles(t.Context(), textSearch{root: root, max: 100})
		assert.Equal(t, []string{"ok.txt"}, fs)
		assert.True(t, trunc, "files")
		ms, trunc := m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 100})
		require.Len(t, ms, 1)
		assert.Equal(t, "ok.txt", ms[0].Path)
		assert.True(t, trunc, "content")
	})
}

// A file the walk lists but content search cannot open is a hole in the answer too.
func TestSearchContent_UnreadableFileIsTruncated(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads everything")
	}
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		writeFile(t, root, "ok.txt", "hit\n")
		writeFile(t, root, "locked.txt", "hit\n")
		require.NoError(t, os.Chmod(filepath.Join(root, "locked.txt"), 0))
		ms, trunc := m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 100})
		require.Len(t, ms, 1)
		assert.Equal(t, "ok.txt", ms[0].Path)
		assert.True(t, trunc)
	})
}

func TestSearch_FileNamesWithNewlineOrBadUTF8(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		writeFile(t, root, "a\nb.txt", "hit\n")
		writeFile(t, root, "ok.txt", "hit\n")
		fs, trunc := m.searchFiles(t.Context(), textSearch{root: root, max: 100})
		assert.ElementsMatch(t, []string{"a\nb.txt", "ok.txt"}, fs)
		assert.False(t, trunc)
		ms, _ := m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 100})
		require.NotNil(t, findContent(ms, "a\nb.txt"))

		if err := os.WriteFile(filepath.Join(root, "bad\xff.txt"), []byte("hit\n"), 0o644); err != nil {
			t.Skip("filesystem refuses non-UTF-8 names: ", err)
		}
		fs, trunc = m.searchFiles(t.Context(), textSearch{root: root, max: 100})
		assert.ElementsMatch(t, []string{"a\nb.txt", "ok.txt"}, fs)
		assert.True(t, trunc, "files")
		ms, trunc = m.searchContent(t.Context(), textSearch{root: root, query: "hit", max: 100})
		assert.Len(t, ms, 2)
		assert.True(t, trunc, "content")
	})
}

// APFS cannot make a non-UTF-8 name, so the rg side of that case is driven by a fake rg.
func TestSearch_RgNonUTF8PathIsSkippedAndTruncated(t *testing.T) {
	m := New()
	m.rgPath = fakeRg(t, `printf 'bad\377.txt\000ok.txt'`)
	fs, trunc := m.searchFiles(t.Context(), textSearch{root: t.TempDir(), max: 10})
	assert.Equal(t, []string{"ok.txt"}, fs)
	assert.True(t, trunc)

	m.rgPath = fakeRg(t, `printf '{"type":"match","data":{"path":{"bytes":"YmFk/y50eHQ="},"lines":{"text":"hit\\n"},"line_number":1,"submatches":[{"start":0}]}}\n'`)
	ms, trunc := m.searchContent(t.Context(), textSearch{root: t.TempDir(), query: "hit", max: 10})
	assert.Empty(t, ms)
	assert.True(t, trunc)
}

// Lower-casing "İ" changes its byte length, so a position found in the folded text must be mapped back.
func TestSearchContent_CaseFoldKeepsColumn(t *testing.T) {
	forEachEngine(t, func(t *testing.T, m *FsModule) {
		root := t.TempDir()
		writeFile(t, root, "i.txt", "İİx\n")
		ms, _ := m.searchContent(t.Context(), textSearch{root: root, query: "x", max: 10})
		require.Len(t, ms, 1)
		assert.Equal(t, 3, ms[0].Column)
		assert.Contains(t, ms[0].Preview, "x")
	})
}
