package fs

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/wake/purdex/internal/module/session"
)

// httpSearchRequest is the wire-format body accepted by POST /api/fs/search.
// The handler converts this into the daemon-internal SearchRequest after
// resolving capability roots.
type httpSearchRequest struct {
	Mode  string `json:"mode"`
	Query struct {
		Basename      string `json:"basename"`
		Text          string `json:"text"`
		CaseSensitive bool   `json:"caseSensitive"`
	} `json:"query"`
	Roots   []httpSearchRoot   `json:"roots"`
	Limits  *httpSearchLimits  `json:"limits,omitempty"`
	Filters *httpSearchFilters `json:"filters,omitempty"`
}

type httpSearchRoot struct {
	Kind        string `json:"kind"`
	SessionCode string `json:"sessionCode,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

type httpSearchLimits struct {
	MaxResults int `json:"maxResults,omitempty"`
	MaxDepth   int `json:"maxDepth,omitempty"`
	TimeoutMs  int `json:"timeoutMs,omitempty"`
}

type httpSearchFilters struct {
	ExcludeDirs          []string `json:"excludeDirs,omitempty"`
	ExcludeBasenameGlobs []string `json:"excludeBasenameGlobs,omitempty"`
	RespectGitignore     *bool    `json:"respectGitignore,omitempty"`
}

// handleSearch is the canonical method handler for POST /api/fs/search.
//
// It accepts only capability-based roots. Absolute path roots, unknown kinds,
// missing sessions, and resolved system paths (`/`, `/etc`, `/sys`, `/Users`,
// `$HOME` direct) are all 4xx. The `workspace-projectPath` kind is currently
// 501 — daemon lacks a workspace registry; this is layer-3 follow-up.
func (m *FsModule) handleSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonError(w, "method not allowed", http.StatusMethodNotAllowed, "method_not_allowed")
		return
	}
	limitBody(w, r, maxBodySize)

	var body httpSearchRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid body: "+err.Error(), http.StatusBadRequest, "invalid_request")
		return
	}
	if body.Mode == "" {
		body.Mode = "basename"
	}
	if body.Mode == "files" || body.Mode == "content" {
		m.handleTextSearch(w, r, &body)
		return
	}
	if body.Mode != "basename" {
		jsonError(w, "unsupported mode: "+body.Mode, http.StatusBadRequest, "invalid_request")
		return
	}
	if body.Query.Basename == "" {
		jsonError(w, "query.basename required", http.StatusBadRequest, "invalid_request")
		return
	}
	if len(body.Roots) == 0 {
		jsonError(w, "roots required", http.StatusBadRequest, "invalid_request")
		return
	}

	// One budget for the whole search: limits.timeoutMs (when given) bounds
	// the session-cwd root lookup as well as the walk, so a stuck tmux read
	// cannot hold a 50ms search for the full session-list timeout (#1293).
	ctx := r.Context()
	if body.Limits != nil && body.Limits.TimeoutMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(body.Limits.TimeoutMs)*time.Millisecond)
		defer cancel()
	}

	roots, status, err := m.resolveCapabilityRoots(ctx, body.Roots)
	if err != nil {
		code := "invalid_request"
		if status == http.StatusNotImplemented {
			code = "not_implemented"
		}
		jsonError(w, err.Error(), status, code)
		return
	}

	req := SearchRequest{
		Mode:  body.Mode,
		Query: SearchQuery{Basename: body.Query.Basename},
		Roots: roots,
	}
	if body.Limits != nil {
		req.Limits = SearchLimits{MaxResults: body.Limits.MaxResults, MaxDepth: body.Limits.MaxDepth}
	}
	if body.Filters != nil {
		req.Filters = SearchFilters{
			ExcludeDirs:          body.Filters.ExcludeDirs,
			ExcludeBasenameGlobs: body.Filters.ExcludeBasenameGlobs,
			RespectGitignore:     body.Filters.RespectGitignore,
		}
	}

	resp, err := Search(ctx, req)
	if errors.Is(err, ErrGitignoreParse) {
		jsonError(w, "gitignore parse failure", http.StatusBadRequest, "invalid_request")
		return
	}
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest, "invalid_request")
		return
	}
	jsonOK(w, resp)
}

// resolveCapabilityRoots maps client capability roots to absolute paths and
// validates them against the system-path blocklist.
//
// Returns (roots, statusCode, error). statusCode is meaningful only on error.
//
// Rejects:
//   - Unknown kinds (including `absolute`) → 400
//   - Missing/empty session cwd → 400
//   - System paths (`/`, `/etc`, `/sys`, `/Users` direct, `$HOME` direct) → 400
//
// Defers:
//   - `workspace-projectPath` → 501 (layer-3 follow-up; daemon has no
//     workspace registry yet).
func (m *FsModule) resolveCapabilityRoots(ctx context.Context, roots []httpSearchRoot) ([]SearchRoot, int, error) {
	out := make([]SearchRoot, 0, len(roots))
	for _, r := range roots {
		switch r.Kind {
		case "session-cwd":
			if r.SessionCode == "" {
				return nil, http.StatusBadRequest, errors.New("sessionCode required for session-cwd root")
			}
			// R2-H1: both the cleaned and the symlink-resolved form are checked (see resolveSessionCwd).
			abs, _, _, err := m.resolveSessionCwd(ctx, r.SessionCode, validateNotSystemPath)
			if err != nil {
				return nil, http.StatusBadRequest, err
			}
			out = append(out, SearchRoot{Kind: r.Kind, Absolute: abs})

		case "workspace-projectPath":
			// v6 降級：daemon 暫無 workspace registry — layer-3 follow-up.
			return nil, http.StatusNotImplemented, errors.New("workspace-projectPath roots not yet implemented")

		default:
			return nil, http.StatusBadRequest, errors.New("unsupported root kind: " + r.Kind)
		}
	}
	return out, http.StatusOK, nil
}

// validateNotSystemPath returns an error when `p` is a sensitive system path
// the daemon refuses to walk. Direct children of `/Users` (e.g. `/Users/wake`)
// are rejected too — they're whole-home roots that would expose every project.
// Anything deeper (e.g. `/Users/wake/Workspace`) is allowed.
func validateNotSystemPath(p string) error {
	switch p {
	case "/", "/etc", "/sys", "/Users", "/Volumes":
		return errors.New("system path rejected: " + p)
	}

	// Reject `/Users/<name>` — direct user home roots — but allow deeper
	// paths. Count separators after the prefix.
	if strings.HasPrefix(p, "/Users/") {
		rest := p[len("/Users/"):]
		if rest == "" || !strings.Contains(rest, "/") {
			return errors.New("user-home root level rejected: " + p)
		}
	}

	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if p == filepath.Clean(home) {
			return errors.New("$HOME root rejected")
		}
	}
	return nil
}

// resolveSessionCwd maps a session code to its symlink-resolved working directory. validate, when set, runs on both the
// cleaned and the resolved form: the cleaned one catches lexical attempts like `/etc` (macOS resolves it to
// `/private/etc`), the resolved one catches links from a benign-looking path into a system root. On error the status and
// code say what the caller should answer; a lookup failure, a missing session or cwd, or an unresolvable cwd are all
// 404 session_not_found.
func (m *FsModule) resolveSessionCwd(ctx context.Context, code string, validate func(string) error) (string, int, string, error) {
	info, err := session.GetSessionWithin(ctx, m.sessions, code)
	if err != nil {
		return "", http.StatusNotFound, "session_not_found", errors.New("session lookup failed: " + err.Error())
	}
	if info == nil || info.Cwd == "" {
		return "", http.StatusNotFound, "session_not_found", errors.New("session cwd not found for " + code)
	}
	cleaned := filepath.Clean(info.Cwd)
	if validate != nil {
		if err := validate(cleaned); err != nil {
			return "", http.StatusBadRequest, "invalid_request", err
		}
	}
	abs, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return "", http.StatusNotFound, "session_not_found", errors.New("session cwd unresolvable: " + err.Error())
	}
	if validate != nil {
		if err := validate(abs); err != nil {
			return "", http.StatusBadRequest, "invalid_request", err
		}
	}
	return abs, http.StatusOK, "", nil
}
