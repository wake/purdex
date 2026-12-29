package fs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/devices"
)

type treeEnv struct {
	m    *FsModule
	root string // symlink-resolved, as the daemon reports it
}

func newTreeEnv(t *testing.T) *treeEnv {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	p := newFakeSessionProvider()
	p.setCwd("s1", root)
	return &treeEnv{m: newTestFsModule(t, p), root: root}
}

func (e *treeEnv) put(t *testing.T, rel, content string) {
	t.Helper()
	p := filepath.Join(e.root, rel)
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o755))
	require.NoError(t, os.WriteFile(p, []byte(content), 0o644))
}

func (e *treeEnv) link(t *testing.T, target, rel string) {
	t.Helper()
	require.NoError(t, os.Symlink(target, filepath.Join(e.root, rel)))
}

func (e *treeEnv) read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(e.root, rel))
	require.NoError(t, err)
	return string(b)
}

func (e *treeEnv) call(h http.HandlerFunc, body map[string]any) *httptest.ResponseRecorder {
	if _, ok := body["root"]; !ok {
		body["root"] = map[string]any{"kind": "session-cwd", "sessionCode": "s1"}
	}
	return postJSON(h, body)
}

type treeListResp struct {
	Root      string      `json:"root"`
	Entries   []treeEntry `json:"entries"`
	Truncated bool        `json:"truncated"`
}

func (e *treeEnv) list(t *testing.T, path string, hidden bool) treeListResp {
	t.Helper()
	w := e.call(e.m.handleTreeList, map[string]any{"path": path, "showHidden": hidden})
	require.Equal(t, 200, w.Code, w.Body.String())
	var r treeListResp
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &r))
	return r
}

func entryByName(es []treeEntry, name string) *treeEntry {
	for i := range es {
		if es[i].Name == name {
			return &es[i]
		}
	}
	return nil
}

func TestTreeList_Fields(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a.txt", "hello")
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "d"), 0o755))
	r := e.list(t, "", false)
	assert.Equal(t, e.root, r.Root)
	assert.False(t, r.Truncated)
	f := entryByName(r.Entries, "a.txt")
	require.NotNil(t, f)
	assert.False(t, f.IsDir)
	assert.False(t, f.IsSymlink)
	assert.EqualValues(t, 5, f.Size)
	assert.NotZero(t, f.Mtime)
	d := entryByName(r.Entries, "d")
	require.NotNil(t, d)
	assert.True(t, d.IsDir)
}

func TestTreeList_EmptyIsArray(t *testing.T) {
	e := newTreeEnv(t)
	w := e.call(e.m.handleTreeList, map[string]any{"path": ""})
	assert.Contains(t, w.Body.String(), `"entries":[]`)
}

func TestTreeList_Hidden(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, ".h", "x")
	e.put(t, "v", "x")
	assert.Len(t, e.list(t, "", false).Entries, 1)
	assert.Len(t, e.list(t, "", true).Entries, 2)
}

func TestTreeList_Limit(t *testing.T) {
	e := newTreeEnv(t)
	for i := 0; i < 5001; i++ {
		e.put(t, fmt.Sprintf("f%05d", i), "")
	}
	r := e.list(t, "", false)
	assert.Len(t, r.Entries, 5000)
	assert.True(t, r.Truncated)
}

func TestTreeList_LimitCountsOnlyVisible(t *testing.T) {
	e := newTreeEnv(t)
	for i := 0; i < 4999; i++ {
		e.put(t, fmt.Sprintf("f%05d", i), "")
	}
	for i := 0; i < 10; i++ {
		e.put(t, fmt.Sprintf(".h%02d", i), "")
	}
	r := e.list(t, "", false)
	assert.Len(t, r.Entries, 4999)
	assert.False(t, r.Truncated)
	r = e.list(t, "", true)
	assert.Len(t, r.Entries, 5000)
	assert.True(t, r.Truncated)
}

func TestTreeList_Errors(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "file", "x")
	w := e.call(e.m.handleTreeList, map[string]any{"path": "file"})
	assert.Equal(t, 400, w.Code)
	assert.Equal(t, "not_dir", errCode(t, w))
	w = e.call(e.m.handleTreeList, map[string]any{"path": "nope"})
	assert.Equal(t, 404, w.Code)
	assert.Equal(t, "not_found", errCode(t, w))
}

func TestTreeList_Symlinks(t *testing.T) {
	e := newTreeEnv(t)
	outside := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "in"), 0o755))
	e.link(t, "in", "inlink")
	e.link(t, outside, "outlink")
	e.link(t, "inlink", "chain")                   // in-root link to an in-root link: still a folder
	e.link(t, "../../../../../../../../tmp", "up") // relative target that climbs out
	e.link(t, "outlink", "chain2")                 // two hops, ends outside
	e.link(t, "nowhere", "dangling")
	r := e.list(t, "", false)
	for name, want := range map[string]bool{"inlink": true, "chain": true, "outlink": false, "up": false, "chain2": false, "dangling": false} {
		en := entryByName(r.Entries, name)
		require.NotNil(t, en, name)
		assert.True(t, en.IsSymlink, name)
		assert.Equal(t, want, en.IsDir, name)
	}
}

func TestTreeEscapes_OutsideRoot(t *testing.T) {
	e := newTreeEnv(t)
	outside := t.TempDir()
	e.put(t, "keep", "k")
	e.link(t, outside, "out")
	e.link(t, "out", "out2")
	e.link(t, "../..", "up")
	e.link(t, "../../no-such-dir/x", "gone")                    // leaves the root, and what it points at is missing
	e.link(t, filepath.Join(outside, "no-such-dir"), "goneAbs") // absolute, missing
	e.link(t, "gone", "gone2")                                  // two links, the last one leaves and is missing
	cases := []struct {
		name string
		h    http.HandlerFunc
		body map[string]any
	}{
		{"list through link", e.m.handleTreeList, map[string]any{"path": "out"}},
		{"list through two links", e.m.handleTreeList, map[string]any{"path": "out2"}},
		{"list through relative link", e.m.handleTreeList, map[string]any{"path": "up"}},
		{"list through link to a missing outside path", e.m.handleTreeList, map[string]any{"path": "gone"}},
		{"list through absolute link to a missing outside path", e.m.handleTreeList, map[string]any{"path": "goneAbs"}},
		{"list through two links to a missing outside path", e.m.handleTreeList, map[string]any{"path": "gone2"}},
		{"create under a link to a missing outside path", e.m.handleTreeCreate, map[string]any{"path": "gone/n", "kind": "file"}},
		{"list dotdot", e.m.handleTreeList, map[string]any{"path": "../x"}},
		{"list absolute", e.m.handleTreeList, map[string]any{"path": "/etc"}},
		{"create through link", e.m.handleTreeCreate, map[string]any{"path": "out/n", "kind": "file"}},
		{"create dir through link", e.m.handleTreeCreate, map[string]any{"path": "out/n", "kind": "dir"}},
		{"create dotdot", e.m.handleTreeCreate, map[string]any{"path": "../n", "kind": "file"}},
		{"rename from through link", e.m.handleTreeRename, map[string]any{"from": "out/x", "to": "y"}},
		{"rename to through link", e.m.handleTreeRename, map[string]any{"from": "keep", "to": "out/y"}},
		{"rename to absolute", e.m.handleTreeRename, map[string]any{"from": "keep", "to": "/tmp/y"}},
		{"delete through link", e.m.handleTreeDelete, map[string]any{"path": "out/x"}},
		{"delete dotdot", e.m.handleTreeDelete, map[string]any{"path": "../x"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := e.call(c.h, c.body)
			assert.Equal(t, 400, w.Code, w.Body.String())
			assert.Equal(t, "outside_root", errCode(t, w))
		})
	}
	entries, _ := os.ReadDir(outside)
	assert.Empty(t, entries, "nothing was created in or moved into the outside folder")
	assert.Equal(t, "k", e.read(t, "keep"))
}

func TestTreeEscapes_DeleteOutsideTargetSurvives(t *testing.T) {
	e := newTreeEnv(t)
	outside := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(outside, "x"), []byte("x"), 0o644))
	e.link(t, outside, "out")
	w := e.call(e.m.handleTreeDelete, map[string]any{"path": "out/x"})
	assert.Equal(t, 400, w.Code)
	_, err := os.Stat(filepath.Join(outside, "x"))
	assert.NoError(t, err)
}

func TestTreeCreate(t *testing.T) {
	e := newTreeEnv(t)
	w := e.call(e.m.handleTreeCreate, map[string]any{"path": "a.txt", "kind": "file"})
	assert.Equal(t, 201, w.Code)
	assert.JSONEq(t, `{"path":"a.txt"}`, w.Body.String())
	assert.Equal(t, "", e.read(t, "a.txt"))
	w = e.call(e.m.handleTreeCreate, map[string]any{"path": "d", "kind": "dir"})
	assert.Equal(t, 201, w.Code)
	fi, err := os.Stat(filepath.Join(e.root, "d"))
	require.NoError(t, err)
	assert.True(t, fi.IsDir())
}

func TestTreeCreate_Exists(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a.txt", "mine")
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "d"), 0o755))
	w := e.call(e.m.handleTreeCreate, map[string]any{"path": "a.txt", "kind": "file"})
	assert.Equal(t, 409, w.Code)
	assert.Equal(t, "exists", errCode(t, w))
	assert.Equal(t, "mine", e.read(t, "a.txt"))
	w = e.call(e.m.handleTreeCreate, map[string]any{"path": "d", "kind": "dir"})
	assert.Equal(t, 409, w.Code)
	assert.Equal(t, "exists", errCode(t, w))
}

func TestTreeCreate_Invalid(t *testing.T) {
	e := newTreeEnv(t)
	w := e.call(e.m.handleTreeCreate, map[string]any{"path": "no/parent", "kind": "file"})
	assert.Equal(t, 404, w.Code)
	for _, body := range []map[string]any{{"path": "", "kind": "file"}, {"path": "x", "kind": "pipe"}, {"path": "x"}} {
		w = e.call(e.m.handleTreeCreate, body)
		assert.Equal(t, 400, w.Code, "%v", body)
		assert.Equal(t, "invalid_request", errCode(t, w))
	}
}

func TestTreeRename(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a", "A")
	e.put(t, "d/inner", "I")
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "dst"), 0o755))
	w := e.call(e.m.handleTreeRename, map[string]any{"from": "a", "to": "dst/b"})
	assert.Equal(t, 204, w.Code)
	assert.Empty(t, w.Body.String())
	assert.Equal(t, "A", e.read(t, "dst/b"))
	assert.False(t, exists(filepath.Join(e.root, "a")))
	w = e.call(e.m.handleTreeRename, map[string]any{"from": "d", "to": "d2"})
	assert.Equal(t, 204, w.Code)
	assert.Equal(t, "I", e.read(t, "d2/inner"))
}

func TestTreeRename_MovesLinkItself(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "target", "T")
	e.link(t, "target", "ln")
	w := e.call(e.m.handleTreeRename, map[string]any{"from": "ln", "to": "ln2"})
	assert.Equal(t, 204, w.Code)
	assert.Equal(t, "T", e.read(t, "target"))
	dest, err := os.Readlink(filepath.Join(e.root, "ln2"))
	require.NoError(t, err)
	assert.Equal(t, "target", dest)
}

func TestTreeRename_TargetExists(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a", "A")
	e.put(t, "b", "B")
	w := e.call(e.m.handleTreeRename, map[string]any{"from": "a", "to": "b"})
	assert.Equal(t, 409, w.Code)
	assert.Equal(t, "exists", errCode(t, w))
	assert.Equal(t, "A", e.read(t, "a"))
	assert.Equal(t, "B", e.read(t, "b"))
}

func TestTreeRename_Invalid(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "d/x", "x")
	e.put(t, "f", "f")
	for _, body := range []map[string]any{
		{"from": "d", "to": "d/sub"},
		{"from": "d", "to": "d"},
		{"from": "", "to": "x"},
		{"from": "f", "to": ""},
	} {
		w := e.call(e.m.handleTreeRename, body)
		assert.Equal(t, 400, w.Code, "%v", body)
		assert.Equal(t, "invalid_request", errCode(t, w), "%v", body)
	}
	assert.Equal(t, "x", e.read(t, "d/x"))
	w := e.call(e.m.handleTreeRename, map[string]any{"from": "missing", "to": "n"})
	assert.Equal(t, 404, w.Code)
}

func TestTreeRename_UnsupportedDoesNotFallBack(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a", "A")
	e.m.ops.renameExclAt = func(int, string, int, string) error { return os.ErrInvalid } // not an fs error: io_error
	linked := false
	e.m.ops.linkFile = func(string, string) error { linked = true; return nil }
	w := e.call(e.m.handleTreeRename, map[string]any{"from": "a", "to": "b"})
	assert.Equal(t, 500, w.Code)
	assert.Equal(t, "io_error", errCode(t, w))
	assert.False(t, linked)
	assert.Equal(t, "A", e.read(t, "a"))
}

func TestTreeRename_UsesNoReplaceRename(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a", "A")
	called := false
	real := renameExclAt
	e.m.ops.renameExclAt = func(a int, b string, c int, d string) error { called = true; return real(a, b, c, d) }
	assert.Equal(t, 204, e.call(e.m.handleTreeRename, map[string]any{"from": "a", "to": "b"}).Code)
	assert.True(t, called)
}

func TestTreeDelete(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "f", "x")
	e.put(t, "d/deep/g", "x")
	w := e.call(e.m.handleTreeDelete, map[string]any{"path": "f"})
	assert.Equal(t, 204, w.Code)
	assert.Empty(t, w.Body.String())
	assert.False(t, exists(filepath.Join(e.root, "f")))
	assert.Equal(t, 204, e.call(e.m.handleTreeDelete, map[string]any{"path": "d"}).Code)
	assert.False(t, exists(filepath.Join(e.root, "d")))
}

func TestTreeDelete_LinkOnly(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "dir/keep", "k")
	e.link(t, "dir", "ln")
	assert.Equal(t, 204, e.call(e.m.handleTreeDelete, map[string]any{"path": "ln"}).Code)
	assert.False(t, exists(filepath.Join(e.root, "ln")))
	assert.Equal(t, "k", e.read(t, "dir/keep"))
}

func TestTreeDelete_Invalid(t *testing.T) {
	e := newTreeEnv(t)
	w := e.call(e.m.handleTreeDelete, map[string]any{"path": ""})
	assert.Equal(t, 400, w.Code)
	assert.Equal(t, "invalid_request", errCode(t, w))
	w = e.call(e.m.handleTreeDelete, map[string]any{"path": "nope"})
	assert.Equal(t, 404, w.Code)
}

func TestTree_Session(t *testing.T) {
	e := newTreeEnv(t)
	handlers := map[string]http.HandlerFunc{"list": e.m.handleTreeList, "create": e.m.handleTreeCreate, "rename": e.m.handleTreeRename, "delete": e.m.handleTreeDelete}
	for name, h := range handlers {
		w := postJSON(h, map[string]any{"root": map[string]any{"kind": "session-cwd"}, "path": "x"})
		assert.Equal(t, 400, w.Code, name)
		assert.Equal(t, "invalid_request", errCode(t, w), name)
		w = postJSON(h, map[string]any{"root": map[string]any{"kind": "absolute", "sessionCode": "s1"}, "path": "x"})
		assert.Equal(t, 400, w.Code, name)
		w = postJSON(h, map[string]any{"root": map[string]any{"kind": "session-cwd", "sessionCode": "nope"}, "path": "x"})
		assert.Equal(t, 404, w.Code, name)
		assert.Equal(t, "session_not_found", errCode(t, w), name)
	}
}

func TestTree_RootRemoved(t *testing.T) {
	e := newTreeEnv(t)
	gone := filepath.Join(e.root, "gone")
	require.NoError(t, os.Mkdir(gone, 0o755))
	e.m.sessions.(*fakeSessionProvider).setCwd("s2", gone)
	require.NoError(t, os.Remove(gone))
	w := postJSON(e.m.handleTreeList, map[string]any{"root": map[string]any{"kind": "session-cwd", "sessionCode": "s2"}, "path": ""})
	assert.Equal(t, 404, w.Code)
	assert.Equal(t, "session_not_found", errCode(t, w))
}

// Each write, on names that would go through: a refusal can only come from the root.
var treeWrites = []struct {
	name string
	h    func(*FsModule) http.HandlerFunc
	body map[string]any
	ok   int
}{
	{"create", func(m *FsModule) http.HandlerFunc { return m.handleTreeCreate }, map[string]any{"path": "n", "kind": "file"}, 201},
	{"rename", func(m *FsModule) http.HandlerFunc { return m.handleTreeRename }, map[string]any{"from": "a", "to": "c"}, 204},
	{"delete", func(m *FsModule) http.HandlerFunc { return m.handleTreeDelete }, map[string]any{"path": "a"}, 204},
}

func treeWriteBody(body map[string]any, expected string) map[string]any {
	out := map[string]any{"expectedRoot": expected}
	for k, v := range body {
		out[k] = v
	}
	return out
}

func TestTreeWrite_ExpectedRootChanged(t *testing.T) {
	for _, tc := range treeWrites {
		t.Run(tc.name, func(t *testing.T) {
			old, now := newTreeEnv(t), newTreeEnv(t)
			old.put(t, "a", "OLD")
			now.put(t, "a", "NOW")
			w := now.call(tc.h(now.m), treeWriteBody(tc.body, old.root))
			assert.Equal(t, 409, w.Code)
			assert.Equal(t, "root_changed", errCode(t, w))
			assert.NotContains(t, w.Body.String(), old.root)
			assert.NotContains(t, w.Body.String(), now.root)
			for e, content := range map[*treeEnv]string{old: "OLD", now: "NOW"} {
				assert.Len(t, e.list(t, "", true).Entries, 1)
				assert.Equal(t, content, e.read(t, "a"))
			}
		})
	}
}

func TestTreeWrite_ExpectedRootSameOrEmpty(t *testing.T) {
	for _, tc := range treeWrites {
		for _, empty := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s empty=%v", tc.name, empty), func(t *testing.T) {
				e := newTreeEnv(t)
				e.put(t, "a", "A")
				expected := e.root
				if empty {
					expected = ""
				}
				w := e.call(tc.h(e.m), treeWriteBody(tc.body, expected))
				assert.Equal(t, tc.ok, w.Code, w.Body.String())
			})
		}
	}
}

// The value to send is the root a list answered, also when the session's directory is a link.
func TestTreeWrite_ExpectedRootThroughLink(t *testing.T) {
	e := newTreeEnv(t)
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "one"), 0o755))
	require.NoError(t, os.Mkdir(filepath.Join(e.root, "two"), 0o755))
	e.link(t, "one", "cwd")
	link := filepath.Join(e.root, "cwd")
	e.m.sessions.(*fakeSessionProvider).setCwd("s1", link)
	listed := e.list(t, "", false).Root
	w := e.call(e.m.handleTreeCreate, map[string]any{"path": "x", "kind": "file", "expectedRoot": listed})
	assert.Equal(t, 201, w.Code, w.Body.String())
	require.NoError(t, os.Remove(link))
	e.link(t, "two", "cwd")
	w = e.call(e.m.handleTreeCreate, map[string]any{"path": "y", "kind": "file", "expectedRoot": listed})
	assert.Equal(t, 409, w.Code)
	assert.Equal(t, "root_changed", errCode(t, w))
	assert.False(t, exists(filepath.Join(e.root, "one", "y")))
	assert.False(t, exists(filepath.Join(e.root, "two", "y")))
}

func TestTree_DeviceForbidden(t *testing.T) {
	e := newTreeEnv(t)
	e.put(t, "a", "A")
	e.put(t, "b", "B")
	bodies := map[string]map[string]any{
		"list":   {"path": ""},
		"create": {"path": "n", "kind": "file"},
		"rename": {"from": "a", "to": "c"},
		"delete": {"path": "b"},
	}
	handlers := map[string]http.HandlerFunc{"list": e.m.handleTreeList, "create": e.m.handleTreeCreate, "rename": e.m.handleTreeRename, "delete": e.m.handleTreeDelete}
	for name, h := range handlers {
		body := bodies[name]
		body["root"] = map[string]any{"kind": "session-cwd", "sessionCode": "s1"}
		body["expectedRoot"] = "/elsewhere" // the device check answers first
		b, _ := json.Marshal(body)
		req := httptest.NewRequest("POST", "/", bytes.NewReader(b)).WithContext(devices.WithPrincipal(context.Background(), devices.Principal{ID: "d1"}))
		w := httptest.NewRecorder()
		h(w, req)
		assert.Equal(t, 403, w.Code, name)
		assert.Equal(t, "device_forbidden", errCode(t, w), name)
	}
	assert.Equal(t, "A", e.read(t, "a"))
	assert.Equal(t, "B", e.read(t, "b"))
	assert.False(t, exists(filepath.Join(e.root, "n")))
	assert.False(t, exists(filepath.Join(e.root, "c")))
}

func TestTreeList_HomeAsRoot(t *testing.T) {
	e := newTreeEnv(t)
	t.Setenv("HOME", e.root)
	e.put(t, "x", "x")
	assert.Len(t, e.list(t, "", false).Entries, 1)
}

func TestTree_RoutesRegistered(t *testing.T) {
	e := newTreeEnv(t)
	mux := http.NewServeMux()
	e.m.RegisterRoutes(mux)
	for _, op := range []string{"list", "create", "rename", "delete"} {
		_, pattern := mux.Handler(httptest.NewRequest("POST", "/api/fs/tree/"+op, nil))
		assert.Equal(t, "POST /api/fs/tree/"+op, pattern)
	}
}

func TestTreeError_RootIsSlash(t *testing.T) {
	p := newFakeSessionProvider()
	p.setCwd("s1", "/")
	e := &treeEnv{m: newTestFsModule(t, p), root: "/"}
	w := e.call(e.m.handleTreeList, map[string]any{"path": "no-such-dir-purdex-tree-test"})
	assert.Equal(t, 404, w.Code, w.Body.String())
	assert.Equal(t, "not_found", errCode(t, w))

	// a leading .. under / does not leave the root by walking (the parent of / is /), so the lexical check answers it
	w = e.call(e.m.handleTreeList, map[string]any{"path": "../tmp"})
	assert.Equal(t, 400, w.Code, w.Body.String())
	assert.Equal(t, "outside_root", errCode(t, w))
}
