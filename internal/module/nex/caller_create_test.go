package nex

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

func TestStrictObject(t *testing.T) {
	obj, ref := strictObject([]byte(` {"brief": "a\u0062", "labels": {"x": [1, {"y": null}]}} `), "brief", "labels")
	require.Nil(t, ref)
	assert.Equal(t, `"a\u0062"`, string(obj["brief"]), "as it came")
	obj, ref = strictObject([]byte(`{}`))
	assert.Nil(t, ref)
	assert.Empty(t, obj)

	for _, body := range []string{``, `null`, `[]`, `"brief"`, `{`, `{"brief":"a"`, `{"brief":}`, `{"brief":"a",}`, `{"brief" "a"}`, `{brief:1}`,
		`{"brief":"a"}{}`, `{"brief":"a"} x`, `{"brief":"a"}]`} {
		_, ref := strictObject([]byte(body), "brief")
		require.NotNil(t, ref, body)
		assert.Equal(t, refusal{Status: 400, Code: "bad_request"}, *ref, body)
	}
	for _, body := range []string{`{"Brief":"a"}`, `{"mode":"a"}`, `{"brief":"a","brief":"b"}`, `{"\u0062rief":"a","brief":"b"}`} {
		_, ref = strictObject([]byte(body), "brief")
		require.NotNil(t, ref, body)
		assert.Equal(t, refusal{Status: 400, Code: "field_not_allowed"}, *ref, "%s: and the name is not said", body)
	}
	_, ref = strictObject([]byte(`{"zz":1,"origin":"a"}`), "brief")
	require.NotNil(t, ref)
	assert.Equal(t, refusal{Status: 400, Code: "field_not_allowed", Detail: map[string]any{"field": "origin"}}, *ref)

	most := `{"brief":"` + strings.Repeat("a", callerBodyMax-len(`{"brief":""}`)) + `"}`
	_, ref = strictObject([]byte(most), "brief")
	assert.Nil(t, ref)
	_, ref = strictObject([]byte(most+" "), "brief")
	require.NotNil(t, ref)
	assert.Equal(t, refusal{Status: 413, Code: "body_too_large"}, *ref)
}

func TestJSONString(t *testing.T) {
	s, ok := jsonString(json.RawMessage(`"a\n"`))
	assert.True(t, ok)
	assert.Equal(t, "a\n", s)
	for _, raw := range []string{"", "null", "1", "[]"} {
		_, ok := jsonString(json.RawMessage(raw))
		assert.False(t, ok, raw)
	}
}

func TestResolveCallerCwd(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	dir := filepath.Join(root, "chat")
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "sub"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(root, "chat-2"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "file"), nil, 0o600))
	require.NoError(t, os.Symlink(filepath.Join(root, "chat-2"), filepath.Join(dir, "out")))
	require.NoError(t, os.Symlink(filepath.Join(dir, "sub"), filepath.Join(root, "in")))
	for asked, want := range map[string]string{
		dir: dir, dir + "/": dir, dir + "/sub": dir + "/sub", dir + "/./sub": dir + "/sub", dir + "/..x": "", root + "/in": dir + "/sub",
		dir + "/sub/..": "", root + "/chat-2/../chat": "", dir + "/..": "", dir + "/../chat-2": "", root + "/chat-2": "", dir + "/out": "", dir + "/file": "", dir + "/none": "", "chat": "", ".": "", "": "", "/": "",
	} {
		got, ok := resolveCallerCwd(dir, asked)
		assert.Equal(t, want != "", ok, asked)
		if ok {
			assert.Equal(t, want, got, asked)
		}
	}
	assert.True(t, inCallerDir("/a", "/a/é"))
	assert.False(t, inCallerDir("/a", "/a/\xff"), "not what the engine would get")
	t.Chdir(dir)
	_, ok := resolveCallerCwd(dir, "sub")
	assert.False(t, ok, "a relative one that would be inside")

	require.NoError(t, os.Rename(dir, dir+"-moved"))
	_, ok = resolveCallerCwd(dir, dir)
	assert.False(t, ok, "gone")
	require.NoError(t, os.Symlink(filepath.Join(root, "chat-2"), dir))
	_, ok = resolveCallerCwd(dir, dir)
	assert.False(t, ok, "it leads elsewhere now")
	_, ok = resolveCallerCwd(dir, root+"/chat-2")
	assert.False(t, ok)
}

// createFixture is a caller and a good request of its, with members replaced (nil removes one).
func createFixture(t *testing.T) (c callerdb.Caller, build func(with map[string]any) (map[string]any, *refusal)) {
	f := newGatewayFixture(t, answerWith(200, "{}"))
	c, err := f.m.callers.Get(f.id)
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(filepath.Join(c.Dir, "sub"), 0o755))
	c.Models, c.Efforts, c.WritablePaths = []string{"haiku", "sonnet"}, []string{"low"}, []string{"out.md", "a/b.md"}
	g := &callerGateway{m: f.m}
	return c, func(with map[string]any) (map[string]any, *refusal) {
		body := map[string]any{"provider": "claude", "sandbox_profile": "confined", "brief": "hello", "model": "haiku", "effort": "low",
			"mounts": []any{map[string]any{"path": c.Dir, "role": "cwd"}}}
		for k, v := range with {
			if body[k] = v; v == nil {
				delete(body, k)
			}
		}
		b, err := json.Marshal(body)
		require.NoError(t, err)
		out, ref := g.buildCreate(c, b)
		if ref != nil {
			assert.Nil(t, out)
			return nil, ref
		}
		var got map[string]any
		require.NoError(t, json.Unmarshal(out, &got))
		return got, nil
	}
}

// What the engine gets is the daemon's for everything a caller does not decide.
func TestBuildCreate(t *testing.T) {
	c, build := createFixture(t)
	got, ref := build(nil)
	require.Nil(t, ref)
	want := map[string]any{"provider": "claude", "sandbox_profile": "confined", "brief": "hello", "model": "haiku", "effort": "low",
		"mounts": []any{map[string]any{"path": c.Dir, "role": "cwd", "writable": false}},
		"labels": map[string]any{"pdx.caller": c.ID}, "origin": "purdex://host/" + testHostID + "/caller/" + c.ID}
	assert.Equal(t, want, got)

	got, ref = build(map[string]any{"title": "<t>", "labels": map[string]any{"msg": "1"}, "writable_paths": []string{"a/b.md"},
		"mounts": []any{map[string]any{"path": c.Dir + "/.", "role": "cwd", "writable": false}}})
	require.Nil(t, ref)
	want["title"], want["labels"], want["writable_paths"] = "<t>", map[string]any{"msg": "1", "pdx.caller": c.ID}, []any{"a/b.md"}
	want["mounts"] = []any{map[string]any{"path": c.Dir, "role": "cwd", "writable": true}}
	assert.Equal(t, want, got)

	got, ref = build(map[string]any{"writable_paths": []string{}, "mounts": []any{map[string]any{"path": c.Dir + "/sub", "role": "cwd", "writable": true}}})
	require.Nil(t, ref)
	assert.NotContains(t, got, "writable_paths")
	assert.Equal(t, []any{map[string]any{"path": c.Dir + "/sub", "role": "cwd", "writable": false}}, got["mounts"])
}

func TestBuildCreate_Refused(t *testing.T) {
	c, build := createFixture(t)
	raw := func(s string) json.RawMessage { return json.RawMessage(s) }
	mount := func(path, role any) map[string]any { return map[string]any{"path": path, "role": role} }
	good := mount(c.Dir, "cwd")
	for _, tc := range []struct {
		member string
		values []any
		code   string
	}{
		{"provider", []any{nil, "", "codex", "Claude", raw("null"), 1}, "provider_not_allowed"},
		{"sandbox_profile", []any{nil, "", raw("null"), "trusted", "handoff", "Confined", " confined", 1, []string{"confined"}}, "profile_not_allowed"},
		{"mounts", []any{nil, raw("null"), "x", []any{}, []any{good, good}, []any{"x"}, []any{raw("null")}, []any{mount(c.Dir, "repo")}, []any{mount(c.Dir, nil)},
			[]any{mount(c.Dir+"/..", "cwd")}, []any{mount("sub", "cwd")}, []any{mount(1, "cwd")}}, "cwd_not_allowed"},
		{"mounts", []any{[]any{map[string]any{"path": c.Dir, "role": "cwd", "Path": "/"}}, raw(`[{"path":"/","path":"/"}]`)}, "field_not_allowed"},
		{"mode", []any{"x"}, "field_not_allowed"},
		{"brief", []any{nil, "", " \n", raw("null"), 1}, "invalid_brief"},
		{"model", []any{nil, "", raw("null"), "opus", "Haiku", 1}, "model_not_allowed"},
		{"effort", []any{nil, "", raw("null"), "max", 1}, "effort_not_allowed"},
		{"writable_paths", []any{raw("null"), "out.md", []string{"other.md"}, []string{"out.md", "./out.md"}, []string{""}, []any{1}, []any{raw("null")}}, "writable_path_not_allowed"},
		{"labels", []any{raw("null"), "x", []any{}, map[string]any{"pdx.x": "1"}, map[string]any{"pdx.caller": otherID},
			map[string]any{"purdex.session_id": "1"}, map[string]any{"purdex.model": "opus"},
			raw(`{"\u0070dx.caller":"1"}`), raw(`{"a":"1","a":"2"}`)}, "label_not_allowed"},
		{"Sandbox_Profile", []any{"trusted"}, "field_not_allowed"},
		{"account", []any{"x"}, "field_not_allowed"},
	} {
		for _, v := range tc.values {
			_, ref := build(map[string]any{tc.member: v})
			require.NotNil(t, ref, "%s %v", tc.member, v)
			assert.Equal(t, refusal{Status: 400, Code: tc.code}, *ref, "%s %v", tc.member, v)
		}
	}
	for _, member := range []string{"resume_session_id", "start_idle", "attachments", "permission_timeout_s", "origin", "disable_auto_memory"} {
		_, ref := build(map[string]any{member: raw("null")})
		require.NotNil(t, ref, member)
		assert.Equal(t, refusal{Status: 400, Code: "field_not_allowed", Detail: map[string]any{"field": member}}, *ref)
	}
	_, ref := build(map[string]any{"writable_paths": []string{"out.md"}, "mounts": []any{mount(c.Dir+"/sub", "cwd")}})
	require.NotNil(t, ref)
	assert.Equal(t, "writable_path_not_allowed", ref.Code, "the same name is another file there")

	c.WritablePaths = nil
	_, ok := callerWritable(c, c.Dir, raw(`["out.md"]`))
	assert.False(t, ok, "none is registered")
}
