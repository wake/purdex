package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	callerTestID    = "nc_0123456789ab"
	callerTestToken = "pdxn_" + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" // made up
)

// callerDaemon answers the callers' routes and notes what it was asked.
type callerDaemon struct {
	create, revoke http.HandlerFunc
	list, audit    string
	calls          []string // "METHOD path", without the health probes
	body           map[string]any
}

func (d *callerDaemon) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/health" {
		io.WriteString(w, `{"ok":true,"boot_id":"b1"}`)
		return
	}
	d.calls = append(d.calls, r.Method+" "+r.URL.Path)
	switch r.Method {
	case http.MethodPost:
		json.NewDecoder(r.Body).Decode(&d.body)
		d.create(w, r)
	case http.MethodDelete:
		d.revoke(w, r)
	default:
		if strings.HasSuffix(r.URL.Path, "/audit") {
			d.calls[len(d.calls)-1] += "?" + r.URL.RawQuery
			io.WriteString(w, d.audit)
			return
		}
		io.WriteString(w, d.list)
	}
}

func answerWith(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, body)
	}
}

func createdCaller(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]any{"id": callerTestID, "token": callerTestToken, "name": "chat"})
}

// driveCaller runs the command against d. Whatever happens, the token is on neither stream.
func driveCaller(t *testing.T, d *callerDaemon, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	srv, cfg := fakePeersDaemon(t, d.serve)
	defer srv.Close()
	var out, errs bytes.Buffer
	code = runNexCallerCmd(context.Background(), append(args[:1:1], append([]string{"--config", cfg}, args[1:]...)...), &out, &errs)
	assert.NotContains(t, out.String()+errs.String(), callerTestToken[5:])
	return code, out.String(), errs.String()
}

func createArgs(out string, more ...string) []string {
	return append([]string{"create", "--name", "chat", "--dir", "/r/chat", "--model", "haiku", "--effort", "low", "--out", out}, more...)
}

func TestNexCaller_CreateWritesFileOnly(t *testing.T) {
	d := &callerDaemon{create: createdCaller}
	out := filepath.Join(t.TempDir(), "token")
	code, stdout, stderr := driveCaller(t, d, createArgs(out, "--model", "sonnet", "--writable", "notes.md", "--max-running", "1")...)
	require.Equal(t, ExitOK, code, stderr)
	raw, err := os.ReadFile(out)
	require.NoError(t, err)
	assert.Equal(t, callerTestToken+"\n", string(raw))
	st, err := os.Stat(out)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o600), st.Mode().Perm())
	for _, want := range []string{callerTestID, "chat", out, "69"} {
		assert.Contains(t, stdout, want)
	}
	assert.Equal(t, map[string]any{"name": "chat", "dir": "/r/chat", "models": []any{"haiku", "sonnet"}, "efforts": []any{"low"},
		"writable_paths": []any{"notes.md"}, "max_running": 1.0}, d.body, "a limit that is not given is left to the daemon")
	assert.Equal(t, []string{"POST /api/nex-callers"}, d.calls)
}

func TestNexCaller_Usage(t *testing.T) {
	for _, args := range [][]string{
		nil, {"nope"}, {"list", "x"}, {"revoke"}, {"revoke", "../devices"}, {"revoke", callerTestID, "x"},
		{"audit"}, {"audit", "../devices"}, {"audit", "--limit", "0", callerTestID},
		{"create", "--name", "chat", "--dir", "/r", "--model", "m", "--effort", "e"}, // no --out
		createArgs("/nowhere/x", "extra"),
		{"create", "--dir", "/r", "--model", "m", "--effort", "e", "--out", "/nowhere/x"},
	} {
		var out, errs bytes.Buffer
		assert.Equal(t, ExitUsage, runNexCallerCmd(context.Background(), args, &out, &errs), "%q", args)
		assert.Contains(t, errs.String(), "usage: pdx nex caller", "%q", args)
	}
}

func TestNexCaller_OutExists(t *testing.T) {
	d := &callerDaemon{create: createdCaller}
	out := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(out, []byte("mine"), 0o600))
	code, _, _ := driveCaller(t, d, createArgs(out)...)
	assert.Equal(t, ExitError, code)
	assert.Empty(t, d.calls)
	raw, _ := os.ReadFile(out)
	assert.Equal(t, "mine", string(raw))
}

// brokenFile is the real file with one step failing, after that step was done: what is written has to go.
type brokenFile struct {
	*os.File
	step string
}

func (b brokenFile) fail(step string, err error) error {
	if b.step == step {
		return errors.New("disk trouble")
	}
	return err
}
func (b brokenFile) WriteString(s string) (int, error) {
	n, err := b.File.WriteString(s)
	return n, b.fail("write", err)
}
func (b brokenFile) Sync() error  { return b.fail("sync", b.File.Sync()) }
func (b brokenFile) Close() error { return b.fail("close", b.File.Close()) }

func TestNexCaller_WriteFails(t *testing.T) {
	real := openTokenFile
	t.Cleanup(func() { openTokenFile = real })
	for _, step := range []string{"write", "sync", "close"} {
		for _, revokes := range []bool{true, false} {
			openTokenFile = func(path string) (tokenFile, error) {
				f, err := real(path)
				if err != nil {
					return nil, err
				}
				return brokenFile{f.(*os.File), step}, nil
			}
			d := &callerDaemon{create: createdCaller, revoke: answerWith(200, `{"revoked":true}`)}
			if !revokes {
				d.revoke = answerWith(500, `{"error":"store_failed"}`)
			}
			out := filepath.Join(t.TempDir(), "token")
			answer := d.revoke
			d.revoke = func(w http.ResponseWriter, r *http.Request) {
				assert.NoFileExists(t, out, "the token must not lie there while the revoke is waited for")
				answer(w, r)
			}
			code, stdout, stderr := driveCaller(t, d, createArgs(out)...)
			assert.Equal(t, ExitError, code, step)
			assert.Empty(t, stdout, step)
			assert.Equal(t, []string{"POST /api/nex-callers", "DELETE /api/nex-callers/" + callerTestID}, d.calls, step)
			assert.NoFileExists(t, out, step)
			assert.Contains(t, stderr, "disk trouble", step)
			assert.Equal(t, !revokes, strings.Contains(stderr, "pdx nex caller revoke --config '"), stderr)
			assert.Equal(t, !revokes, strings.Contains(stderr, "' "+callerTestID+"\n"), stderr)
		}
	}
}

// What the daemon did is not known: asked once, the file is gone, and the person is told how to look.
func TestNexCaller_CreateUnknown(t *testing.T) {
	for name, h := range map[string]http.HandlerFunc{
		"cut off": func(w http.ResponseWriter, _ *http.Request) {
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
		},
		"not JSON":          answerWith(201, "<html>"+callerTestToken),
		"no id":             answerWith(201, `{"token":"`+callerTestToken+`"}`),
		"store failed":      answerWith(500, `{"error":"store_failed"}`),
		"token in an error": answerWith(502, callerTestToken),
		"no error code":     answerWith(400, "bad gateway"),
		"redirect": func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
		},
	} {
		d := &callerDaemon{create: h}
		out := filepath.Join(t.TempDir(), "token")
		code, _, stderr := driveCaller(t, d, createArgs(out)...)
		assert.Equal(t, ExitError, code, name)
		assert.Equal(t, []string{"POST /api/nex-callers"}, d.calls, name)
		assert.Contains(t, stderr, "may have been created", name)
		assert.Contains(t, stderr, "pdx nex caller list --config '", name)
		assert.NoFileExists(t, out, name)
	}
}

func TestNexCaller_CreateRefused(t *testing.T) {
	for want, h := range map[string]http.HandlerFunc{
		"dir_overlaps":  answerWith(409, `{"error":"dir_overlaps","detail":"x"}`),
		"not available": answerWith(404, "404 page not found"),
	} {
		d := &callerDaemon{create: h}
		out := filepath.Join(t.TempDir(), "token")
		code, _, stderr := driveCaller(t, d, createArgs(out)...)
		assert.Equal(t, ExitError, code)
		assert.Contains(t, stderr, want)
		assert.NotContains(t, stderr, "may have been created")
		assert.NoFileExists(t, out)
	}
}

// An answer with an id but no usable token: the caller exists and nobody can use it.
func TestNexCaller_CreateBadToken(t *testing.T) {
	d := &callerDaemon{create: answerWith(201, `{"id":"`+callerTestID+`","token":"x"}`), revoke: answerWith(200, `{"revoked":true}`)}
	out := filepath.Join(t.TempDir(), "token")
	code, _, _ := driveCaller(t, d, createArgs(out)...)
	assert.Equal(t, ExitError, code)
	assert.Len(t, d.calls, 2)
	assert.NoFileExists(t, out)
}

func TestNexCaller_ListRevoke(t *testing.T) {
	d := &callerDaemon{
		list: `{"items":[{"id":"` + callerTestID + `","name":"chat","dir":"/r/\u001b[31mchat","models":["haiku","sonnet"],"efforts":["low"],` +
			`"writable_paths":[],"max_running":2,"max_turns_per_hour":30,"max_turn_seconds":300,"created_at":1,"last_used_at":0,"revoked_at":5}]}`,
		revoke: answerWith(200, `{"revoked":true}`),
	}
	code, stdout, stderr := driveCaller(t, d, "list")
	require.Equal(t, ExitOK, code, stderr)
	assert.NotContains(t, stdout, callerTestID)
	assert.Contains(t, stderr, "1 revoked not shown")
	code, stdout, stderr = driveCaller(t, d, "list", "--all")
	require.Equal(t, ExitOK, code, stderr)
	assert.Empty(t, stderr)
	lines := strings.Split(strings.TrimSpace(stdout), "\n")
	require.Len(t, lines, 2)
	for _, want := range []string{callerTestID, "chat", "haiku,sonnet", "low", "30", "300", "never", "revoked"} {
		assert.Contains(t, lines[1], want)
	}
	assert.NotContains(t, stdout, "\x1b")

	code, stdout, _ = driveCaller(t, d, "revoke", callerTestID)
	assert.Equal(t, ExitOK, code)
	assert.Contains(t, stdout, "revoked")

	d.revoke = answerWith(404, `{"error":"caller_not_found"}`)
	code, _, stderr = driveCaller(t, d, "revoke", callerTestID)
	assert.Equal(t, ExitError, code)
	assert.Contains(t, stderr, "caller_not_found")
}

func TestNexCaller_Audit(t *testing.T) {
	d := &callerDaemon{audit: `{"items":[{"id":9,"at":1,"action":"create","execution_id":"x1","status":0,"code":"","dropped":0},` +
		`{"id":7,"at":1,"action":"other","execution_id":"","status":403,"code":"\u001b[31mnot_allowed","dropped":12}],"more":true}`}
	code, stdout, stderr := driveCaller(t, d, "audit", "--limit", "2", "--before", "11", callerTestID)
	require.Equal(t, ExitOK, code, stderr)
	assert.Equal(t, []string{"GET /api/nex-callers/" + callerTestID + "/audit?limit=2&before=11"}, d.calls)
	lines := strings.Split(strings.TrimSpace(stdout), "\n")
	require.Len(t, lines, 3)
	assert.Regexp(t, `^9 .*create +unknown +- +x1 +0`, lines[1])
	assert.Regexp(t, `^7 .*other +403 .*not_allowed +- +12`, lines[2])
	assert.NotContains(t, stdout, "\x1b")
	assert.Contains(t, stderr, "--before 7")
}

// The token is not put where the caller works, by whatever name.
func TestNexCaller_OutInDir(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "sub"), 0o755))
	link := filepath.Join(t.TempDir(), "link")
	require.NoError(t, os.Symlink(filepath.Join(dir, "sub"), link))
	t.Chdir(dir)
	for _, out := range []string{filepath.Join(dir, "token"), filepath.Join(dir, "sub", "token"), filepath.Join(link, "token"), link + "/../token", "token", "sub/token"} {
		d := &callerDaemon{create: createdCaller}
		code, _, stderr := driveCaller(t, d, createArgs(out, "--dir", dir)...)
		assert.Equal(t, ExitError, code, out)
		assert.Contains(t, stderr, "--out is in --dir", out)
		assert.Empty(t, d.calls, out)
		assert.NoFileExists(t, out)
	}
	// the daemon can resolve this one, though nobody can look through it
	shut := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(shut, "in"), 0o000))
	d := &callerDaemon{create: createdCaller}
	code, _, _ := driveCaller(t, d, createArgs(filepath.Join(shut, "token"), "--dir", shut+"/in/..")...)
	assert.Equal(t, ExitError, code)
	assert.Empty(t, d.calls)
	code, _, stderr := driveCaller(t, d, createArgs(filepath.Join(t.TempDir(), "token"), "--dir", shut+"/in/..")...)
	assert.Equal(t, ExitOK, code, stderr)

	code, _, stderr = driveCaller(t, &callerDaemon{create: createdCaller}, createArgs(dir+"-token", "--dir", dir)...)
	assert.Equal(t, ExitOK, code, stderr)
	os.Remove(dir + "-token")
}

// What still runs is said, and is no success.
func TestNexCaller_RevokeNotStopped(t *testing.T) {
	for _, tc := range []struct {
		answer string
		code   int
		stderr string
	}{
		{`{"revoked":true,"stopped":["e1"],"failed":[],"pending":false,"engine":true}`, ExitOK, ""},
		{`{"revoked":false,"stopped":["e1"],"failed":["e2"],"pending":false,"engine":true}`, ExitError, "not stopped yet: e2"},
		{`{"revoked":true,"stopped":["e1"],"failed":[],"pending":true,"engine":true}`, ExitError, "may be executions"},
		{`{"revoked":true,"stopped":["e1"],"failed":[],"pending":false,"engine":false}`, ExitOK, "the engine is not running"},
	} {
		code, stdout, stderr := driveCaller(t, &callerDaemon{revoke: answerWith(200, tc.answer)}, "revoke", callerTestID)
		assert.Equal(t, tc.code, code, tc.answer)
		assert.Contains(t, stdout, "stopped: e1", tc.answer)
		assert.Contains(t, stderr, tc.stderr)
		assert.Equal(t, tc.stderr == "", stderr == "", stderr)
	}
}

// The path is another file when the token is written: nobody would find the token there.
func TestNexCaller_OutReplacedThenCreated(t *testing.T) {
	out := filepath.Join(t.TempDir(), "token")
	d := &callerDaemon{revoke: answerWith(200, `{"revoked":true}`), create: func(w http.ResponseWriter, r *http.Request) {
		os.Rename(out, out+".moved")
		os.WriteFile(out, []byte("mine"), 0o600)
		createdCaller(w, r)
	}}
	code, _, stderr := driveCaller(t, d, createArgs(out)...)
	assert.Equal(t, ExitError, code)
	assert.Len(t, d.calls, 2)
	assert.Contains(t, stderr, "did not end up")
	raw, _ := os.ReadFile(out)
	assert.Equal(t, "mine", string(raw))
}

func TestNexCaller_Umask(t *testing.T) {
	out := filepath.Join(t.TempDir(), "token")
	real := openTokenFile
	t.Cleanup(func() { openTokenFile = real })
	openTokenFile = func(path string) (tokenFile, error) {
		defer syscall.Umask(syscall.Umask(0o777))
		return real(path)
	}
	code, _, stderr := driveCaller(t, &callerDaemon{create: createdCaller}, createArgs(out)...)
	require.Equal(t, ExitOK, code, stderr)
	st, err := os.Stat(out)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o600), st.Mode().Perm())
}

// The hint works from another directory.
func TestNexCaller_HintHasAbsoluteConfig(t *testing.T) {
	srv, cfg := fakePeersDaemon(t, (&callerDaemon{create: answerWith(500, "")}).serve)
	defer srv.Close()
	t.Chdir(filepath.Dir(cfg))
	wd, err := os.Getwd()
	require.NoError(t, err)
	var out, errs bytes.Buffer
	args := createArgs(filepath.Join(t.TempDir(), "token"), "--config", filepath.Base(cfg))
	assert.Equal(t, ExitError, runNexCallerCmd(context.Background(), args, &out, &errs))
	assert.Contains(t, errs.String(), "list --config '"+filepath.Join(wd, filepath.Base(cfg))+"'")
}

// A 200 that does not say so is not a revoked caller.
func TestNexCaller_RevokeUnconfirmed(t *testing.T) {
	for _, body := range []string{"", "{}", `{"revoked":null}`} {
		code, stdout, _ := driveCaller(t, &callerDaemon{revoke: answerWith(200, body)}, "revoke", callerTestID)
		assert.Equal(t, ExitError, code, body)
		assert.Empty(t, stdout, body)
	}
	code, _, _ := driveCaller(t, &callerDaemon{revoke: answerWith(202, `{"revoked":true}`)}, "revoke", callerTestID)
	assert.Equal(t, ExitError, code, "not done yet")
}

// The path is another file by the time the create fails: that one is not ours to delete.
func TestNexCaller_OutReplaced(t *testing.T) {
	out := filepath.Join(t.TempDir(), "token")
	d := &callerDaemon{create: func(w http.ResponseWriter, _ *http.Request) {
		os.Rename(out, out+".moved")
		os.WriteFile(out, []byte("mine"), 0o600)
		answerWith(409, `{"error":"name_in_use"}`)(w, nil)
	}}
	code, _, stderr := driveCaller(t, d, createArgs(out)...)
	assert.Equal(t, ExitError, code)
	assert.Contains(t, stderr, "left alone")
	raw, _ := os.ReadFile(out)
	assert.Equal(t, "mine", string(raw))
}

// ".." after a symlink is the daemon's to resolve.
func TestNexCaller_DirAsGiven(t *testing.T) {
	d := &callerDaemon{create: createdCaller}
	wd, err := os.Getwd()
	require.NoError(t, err)
	for give, want := range map[string]string{"/r/link/../work": "/r/link/../work", "link/../work": wd + "/link/../work"} {
		args := createArgs(filepath.Join(t.TempDir(), "token"), "--dir", give)
		code, _, stderr := driveCaller(t, d, args...)
		require.Equal(t, ExitOK, code, stderr)
		assert.Equal(t, want, d.body["dir"])
	}
}

func TestNexCallerHTTP_NoProxy(t *testing.T) {
	assert.Nil(t, nexCallerHTTP().Transport.(*http.Transport).Proxy)
}

func TestNexMain_OtherSubcommandsUnchanged(t *testing.T) {
	for _, args := range [][]string{nil, {"delegate"}, {"ls"}, {"--config", "caller"}, {"show", "caller"}} {
		assert.False(t, isNexCaller(args), "%q", args)
	}
	assert.True(t, isNexCaller([]string{"caller", "list"}))
}
