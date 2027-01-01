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

// callerCwdPath is the directory a caller asked for, if it is the registered one or below by its name, with no symlink on the way (spec
// §6.2). The name is compared before the disk is looked at, and where a symlink leads makes no difference: otherwise the answer would
// tell what exists elsewhere on the host. The registered one was resolved when the caller was made; a symlink there by now is refused.
func callerCwdPath(registered, asked string) (string, bool) {
	dir := filepath.Clean(asked)
	if dir != registered && !strings.HasPrefix(dir, registered+"/") {
		return "", false
	}
	if real, err := filepath.EvalSymlinks(dir); err != nil || real != dir {
		return "", false
	}
	fi, err := os.Stat(dir)
	return dir, err == nil && fi.IsDir()
}
