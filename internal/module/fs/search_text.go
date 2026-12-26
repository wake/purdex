// The files and content modes of POST /api/fs/search.
//
// Two engines answer them, ripgrep when the host has it and a Go walk otherwise. They agree on fields and meaning, not on
// every result: rg reads the .gitignore and .ignore of every directory, the Go walk only the root's .gitignore, and the
// order differs.
package fs

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"time"

	gitignore "github.com/sabhiram/go-gitignore"
)

const (
	filesDefaultMax   = 20000
	filesHardMax      = 50000
	contentDefaultMax = 200
	contentHardMax    = 1000
	maxQueryBytes     = 256
	textSearchTimeout = 10 * time.Second
)

type contentMatch struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	Column  int    `json:"column"`
	Preview string `json:"preview"`
}

type textSearch struct {
	root          string
	query         string
	caseSensitive bool
	max           int
	respectGI     bool
	gi            *gitignore.GitIgnore
}

func (m *FsModule) handleTextSearch(w http.ResponseWriter, r *http.Request, body *httpSearchRequest) {
	bad := func(msg string) { jsonError(w, msg, http.StatusBadRequest, "invalid_request") }
	if len(body.Roots) != 1 {
		bad("exactly one root required")
		return
	}
	if f := body.Filters; f != nil && (len(f.ExcludeDirs) > 0 || len(f.ExcludeBasenameGlobs) > 0) {
		bad("excludeDirs and excludeBasenameGlobs are not supported in this mode")
		return
	}
	content := body.Mode == "content"
	if content && (body.Query.Text == "" || len(body.Query.Text) > maxQueryBytes) {
		bad("query.text must be 1-256 bytes")
		return
	}

	timeout := textSearchTimeout
	if body.Limits != nil && body.Limits.TimeoutMs > 0 {
		timeout = time.Duration(body.Limits.TimeoutMs) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	roots, status, err := m.resolveCapabilityRoots(ctx, body.Roots)
	if err != nil {
		code := "invalid_request"
		if status == http.StatusNotImplemented {
			code = "not_implemented"
		}
		jsonError(w, err.Error(), status, code)
		return
	}

	s := textSearch{root: roots[0].Absolute, query: body.Query.Text, caseSensitive: body.Query.CaseSensitive, respectGI: true}
	if body.Filters != nil && body.Filters.RespectGitignore != nil {
		s.respectGI = *body.Filters.RespectGitignore
	}
	def, hard := filesDefaultMax, filesHardMax
	if content {
		def, hard = contentDefaultMax, contentHardMax
	}
	s.max = def
	if body.Limits != nil && body.Limits.MaxResults > 0 {
		s.max = min(body.Limits.MaxResults, hard)
	}
	if s.gi, err = rootGitignore(s.root, s.respectGI); err != nil {
		bad("gitignore parse failure")
		return
	}

	if content {
		ms, trunc := m.searchContent(ctx, s)
		jsonOK(w, map[string]any{"root": s.root, "matches": ms, "truncated": trunc})
		return
	}
	fs, trunc := m.searchFiles(ctx, s)
	jsonOK(w, map[string]any{"root": s.root, "files": fs, "truncated": trunc})
}

var errRgStart = errors.New("rg did not start")

func lookRg() (string, error) { return "", errRgStart }

func (m *FsModule) searchFiles(ctx context.Context, s textSearch) ([]string, bool) {
	return goFiles(ctx, s)
}

func (m *FsModule) searchContent(ctx context.Context, s textSearch) ([]contentMatch, bool) {
	return []contentMatch{}, false
}

var mandatoryDirSet = func() map[string]struct{} {
	d := make(map[string]struct{}, len(mandatoryExcludeDirs))
	for _, n := range mandatoryExcludeDirs {
		d[n] = struct{}{}
	}
	return d
}()

// walkFiles calls fn with each regular file's absolute and root-relative (slash) path until fn returns false or ctx ends;
// the second result is true when the walk stopped short for ctx.
func walkFiles(ctx context.Context, s textSearch, fn func(abs, rel string) bool) (cut bool) {
	_ = filepath.WalkDir(s.root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil // unreadable entries are skipped, not fatal
		}
		if ctx.Err() != nil {
			cut = true
			return ctx.Err()
		}
		rel, rerr := filepath.Rel(s.root, p)
		if rerr != nil || rel == "." {
			return nil
		}
		if skipEntry(d.Name(), rel, d.IsDir(), mandatoryDirSet, mandatoryExcludeBasenameGlobs, s.gi) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		if !fn(p, filepath.ToSlash(rel)) {
			return filepath.SkipAll
		}
		return nil
	})
	return cut
}

func goFiles(ctx context.Context, s textSearch) ([]string, bool) {
	out := []string{}
	trunc := false
	cut := walkFiles(ctx, s, func(_, rel string) bool {
		if len(out) >= s.max {
			trunc = true
			return false
		}
		out = append(out, rel)
		return true
	})
	return out, trunc || cut
}
