package nex

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// callerProfile is the only sandbox profile a caller's execution can have.
const callerProfile = "confined"

// buildCreate checks what a caller asks for and makes the engine's request of it (caller token spec §6.1). Nothing is filled in for the
// caller but origin and the label: what decides the cost or the reach of a turn has to be asked for by name.
func (g *callerGateway) buildCreate(c callerdb.Caller, body []byte) ([]byte, *refusal) {
	in, ref := strictObject(body, "provider", "sandbox_profile", "mounts", "brief", "model", "effort", "writable_paths", "title", "labels")
	if ref != nil {
		return nil, ref
	}
	if s, _ := jsonString(in["provider"]); s != "claude" {
		return nil, badRequest("provider_not_allowed")
	}
	if s, _ := jsonString(in["sandbox_profile"]); s != callerProfile {
		return nil, badRequest("profile_not_allowed")
	}
	cwd, ref := callerCwd(c.Dir, in["mounts"])
	if ref != nil {
		return nil, ref
	}
	if s, _ := jsonString(in["brief"]); strings.TrimSpace(s) == "" {
		return nil, badRequest("invalid_brief")
	}
	if s, ok := jsonString(in["model"]); !ok || !slices.Contains(c.Models, s) {
		return nil, badRequest("model_not_allowed")
	}
	if s, ok := jsonString(in["effort"]); !ok || !slices.Contains(c.Efforts, s) {
		return nil, badRequest("effort_not_allowed")
	}
	writable, ok := callerWritable(c, cwd, in["writable_paths"])
	if !ok {
		return nil, badRequest("writable_path_not_allowed")
	}
	labels := map[string]json.RawMessage{}
	if raw, there := in["labels"]; there {
		if labels, ref = readObject(raw); ref != nil {
			return nil, badRequest("label_not_allowed")
		}
		for key := range labels {
			// the daemon's own: whose an execution is, and the model and effort a terminal resumes it with
			if strings.HasPrefix(key, "pdx.") || strings.HasPrefix(key, "purdex.") {
				return nil, badRequest("label_not_allowed")
			}
		}
	}
	labels[callerLabel] = rawJSON(c.ID)

	out := map[string]json.RawMessage{
		"provider":        rawJSON("claude"),
		"sandbox_profile": rawJSON(callerProfile),
		// Nexen does not go by writable: confined and writable_paths are what limits writing
		"mounts": rawJSON([]map[string]any{{"path": cwd, "role": "cwd", "writable": len(writable) > 0}}),
		"brief":  in["brief"],
		"model":  in["model"],
		"effort": in["effort"],
		"labels": rawJSON(labels),
		"origin": rawJSON("purdex://host/" + g.m.opts.Config.HostID + "/caller/" + c.ID),
	}
	if len(writable) > 0 {
		out["writable_paths"] = rawJSON(writable)
	}
	if title, there := in["title"]; there { // as it came: Nexen refuses a title with bad UTF-8, which decoding would hide
		out["title"] = title
	}
	b, err := encodeObject(out)
	if err != nil {
		return nil, badRequest("bad_request")
	}
	return b, nil
}

// callerCwd is the directory of the one mount a caller may ask for.
func callerCwd(registered string, raw json.RawMessage) (string, *refusal) {
	var mounts []json.RawMessage
	if json.Unmarshal(raw, &mounts) != nil || len(mounts) != 1 {
		return "", badRequest("cwd_not_allowed")
	}
	mount, ref := strictObject(mounts[0], "path", "role", "writable")
	if ref != nil && ref.Code == "bad_request" { // not an object
		return "", badRequest("cwd_not_allowed")
	}
	if ref != nil {
		return "", ref
	}
	role, _ := jsonString(mount["role"])
	asked, _ := jsonString(mount["path"])
	cwd, ok := resolveCallerCwd(registered, asked)
	if role != "cwd" || !ok {
		return "", badRequest("cwd_not_allowed")
	}
	return cwd, nil
}

// callerWritable is the files a caller asks to write, each by a name registered for it. Nexen reads the names from the working
// directory, so below the registered one they would be other files.
func callerWritable(c callerdb.Caller, cwd string, raw json.RawMessage) (names []string, ok bool) {
	if raw == nil {
		return nil, true
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil || items == nil {
		return nil, false
	}
	for _, item := range items {
		name, ok := jsonString(item)
		if !ok || !slices.Contains(c.WritablePaths, name) {
			return nil, false
		}
		names = append(names, name)
	}
	return names, len(names) == 0 || cwd == c.Dir
}

// rawJSON is for values that always encode.
func rawJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
