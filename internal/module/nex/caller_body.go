package nex

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// callerBodyMax is how large a body a caller can send (caller token spec §5.4).
const callerBodyMax = 512 << 10

// callerForbidden is the members Nexen knows and a caller must not use (spec §6.1). Only these are named in an answer: any other name
// is the caller's own words.
var callerForbidden = []string{"resume_session_id", "start_idle", "attachments", "permission_timeout_s", "origin", "disable_auto_memory"}

func badRequest(code string) *refusal { return &refusal{Status: http.StatusBadRequest, Code: code} }

// readObject is the one JSON object that body is, its values as they came. encoding/json would take the last of two members with
// one name, and a member in any case; so what is checked here is what the engine is sent, and not body.
func readObject(body []byte) (map[string]json.RawMessage, *refusal) {
	bad := badRequest("bad_request")
	dec := json.NewDecoder(bytes.NewReader(body))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, bad
	}
	obj := map[string]json.RawMessage{}
	for dec.More() {
		t, err := dec.Token()
		name, ok := t.(string)
		if err != nil || !ok {
			return nil, bad
		}
		if _, twice := obj[name]; twice {
			return nil, badRequest("field_not_allowed")
		}
		var value json.RawMessage
		if dec.Decode(&value) != nil {
			return nil, bad
		}
		obj[name] = value
	}
	if _, err := dec.Token(); err != nil {
		return nil, bad
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, bad
	}
	return obj, nil
}

// strictObject is readObject for an object that may have only the allowed members.
func strictObject(body []byte, allowed ...string) (map[string]json.RawMessage, *refusal) {
	if len(body) > callerBodyMax {
		return nil, &refusal{Status: http.StatusRequestEntityTooLarge, Code: "body_too_large"}
	}
	obj, ref := readObject(body)
	if ref != nil {
		return nil, ref
	}
	for _, name := range callerForbidden { // in this order, so that the answer is the same each time
		if _, there := obj[name]; there && !slices.Contains(allowed, name) {
			return nil, &refusal{Status: http.StatusBadRequest, Code: "field_not_allowed", Detail: map[string]any{"field": name}}
		}
	}
	for name := range obj {
		if !slices.Contains(allowed, name) {
			return nil, badRequest("field_not_allowed")
		}
	}
	return obj, nil
}

// jsonString is the string raw is. A null, which encoding/json takes for "", is none, as is a member that is not there.
func jsonString(raw json.RawMessage) (s string, ok bool) {
	return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
}

// resolveCallerCwd is the directory a caller asked for with its symlinks resolved, if it is the registered one or below (spec §6.2).
// Should the registered one be a symlink by now, nothing resolves to it or below. A ".." is refused: the way to it would be walked,
// and the answer would tell whether a directory elsewhere exists.
func resolveCallerCwd(registered, asked string) (string, bool) {
	if !filepath.IsAbs(asked) || slices.Contains(strings.Split(asked, "/"), "..") {
		return "", false
	}
	dir, err := filepath.EvalSymlinks(asked)
	if err != nil || !inCallerDir(registered, dir) {
		return "", false
	}
	fi, err := os.Stat(dir)
	return dir, err == nil && fi.IsDir()
}

// inCallerDir is the comparison of resolveCallerCwd. A name that is not UTF-8 is refused: JSON would carry another one to the engine.
func inCallerDir(registered, dir string) bool {
	return utf8.ValidString(dir) && (dir == registered || strings.HasPrefix(dir, registered+"/"))
}
