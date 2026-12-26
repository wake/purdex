// The files and content modes of POST /api/fs/search.
//
// Two engines answer them, ripgrep when the host has it and a Go walk otherwise. They agree on fields and meaning, not on
// every result: rg reads the .gitignore and .ignore of every directory, the Go walk only the root's .gitignore, and the
// order differs.
package fs

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	gitignore "github.com/sabhiram/go-gitignore"

	"github.com/wake/purdex/internal/execstat"
)

const (
	filesDefaultMax   = 20000
	filesHardMax      = 50000
	contentDefaultMax = 200
	contentHardMax    = 1000
	maxQueryBytes     = 256
	textSearchTimeout = 10 * time.Second

	maxContentFile = 1 << 20 // bigger files are skipped
	maxContentLine = 1 << 20 // longer lines are skipped whole, never cut: a cut line would answer differently per engine
	maxRgLine      = 4 << 20 // rg --json wraps a line in more JSON; longer ones are dropped
	binarySniff    = 8 << 10
	previewBefore  = 60
	previewMax     = 240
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

// lookRg finds rg: PATH first, then the places a daemon started by launchd does not have on its PATH (same as git's gh).
func lookRg() (string, error) {
	if p, err := exec.LookPath("rg"); err == nil {
		return p, nil
	}
	home, _ := os.UserHomeDir()
	for _, d := range []string{"/opt/homebrew/bin", "/usr/local/bin", filepath.Join(home, ".local", "bin")} {
		p := filepath.Join(d, "rg")
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", errRgStart
}

func (m *FsModule) searchFiles(ctx context.Context, s textSearch) ([]string, bool) {
	if rg, err := m.rgPath(); err == nil {
		if out, trunc, err := rgFiles(ctx, rg, s); err == nil {
			return out, trunc
		}
	}
	return goFiles(ctx, s)
}

func (m *FsModule) searchContent(ctx context.Context, s textSearch) ([]contentMatch, bool) {
	if rg, err := m.rgPath(); err == nil {
		if out, trunc, err := rgContent(ctx, rg, s); err == nil {
			return out, trunc
		}
	}
	return goContent(ctx, s)
}

func (s textSearch) rgArgs(tail ...string) []string {
	// --no-require-git: read .gitignore without a .git dir, like the Go walk; the -g globs match a name at any depth.
	args := []string{"--no-config", "--no-messages", "--hidden", "--no-require-git", "--no-ignore-global", "--no-ignore-parent"}
	for _, d := range mandatoryExcludeDirs {
		args = append(args, "-g", "!"+d)
	}
	for _, g := range mandatoryExcludeBasenameGlobs {
		args = append(args, "-g", "!"+g)
	}
	if !s.respectGI {
		args = append(args, "--no-ignore-vcs")
	}
	return append(args, tail...)
}

// runRg feeds each stdout record (a line, or a NUL-terminated path when nul) to onLine until it returns false (a cap was hit) or ctx ends; either kills rg.
// errRgStart means rg never ran, so the caller may use the Go walk instead.
func runRg(ctx context.Context, rg string, s textSearch, args []string, nul bool, onLine func([]byte) bool) (bool, error) {
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := execstat.CommandContext(cctx, "fs-search", rg, args...)
	cmd.Dir = s.root
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return false, errRgStart
	}
	br := bufio.NewReaderSize(out, 64<<10)
	capped := false
	for {
		var line []byte
		long, err := false, error(nil)
		if nul {
			if line, err = br.ReadBytes(0); len(line) > 0 {
				line, err = bytes.TrimSuffix(line, []byte{0}), nil // the last path may lack its NUL
			}
		} else {
			line, long, err = readLine(br, maxRgLine)
		}
		if err != nil {
			break
		}
		if !long && !onLine(line) {
			capped = true
			break
		}
	}
	if capped || ctx.Err() != nil {
		cancel()
		_ = cmd.Wait()
		return true, nil
	}
	// Exit 1 is "no hit"; 2 (some file unreadable) still has usable output but the answer may be incomplete.
	werr := cmd.Wait()
	var ee *exec.ExitError
	return werr != nil && !(errors.As(werr, &ee) && ee.ExitCode() == 1), nil
}

func rgFiles(ctx context.Context, rg string, s textSearch) ([]string, bool, error) {
	out := []string{}
	bad := false
	trunc, err := runRg(ctx, rg, s, s.rgArgs("--files", "--null"), true, func(l []byte) bool {
		if !utf8.Valid(l) {
			bad = true // the JSON answer cannot carry it
			return true
		}
		out = append(out, string(l))
		return len(out) < s.max
	})
	return out, trunc || bad, err
}

type rgEvent struct {
	Type string `json:"type"`
	Data struct {
		Path       struct{ Text string } `json:"path"`
		Lines      struct{ Text string } `json:"lines"`
		LineNumber int                   `json:"line_number"`
		Submatches []struct{ Start int } `json:"submatches"`
	} `json:"data"`
}

func rgContent(ctx context.Context, rg string, s textSearch) ([]contentMatch, bool, error) {
	// No --max-columns: it would cut the line the hit sits in. The query goes after -e and -- ends the flags.
	tail := []string{"--json", "--fixed-strings", "--max-filesize", "1M"}
	if !s.caseSensitive {
		tail = append(tail, "--ignore-case")
	}
	out := []contentMatch{}
	bad := false
	trunc, err := runRg(ctx, rg, s, s.rgArgs(append(tail, "-e", s.query, "--")...), false, func(l []byte) bool {
		var ev rgEvent
		if json.Unmarshal(l, &ev) != nil || ev.Type != "match" {
			return true
		}
		if ev.Data.Path.Text == "" { // rg sends only path.bytes for a non-UTF-8 name
			bad = true
			return true
		}
		if len(ev.Data.Submatches) == 0 || len(ev.Data.Lines.Text) > maxContentLine {
			return true
		}
		line := strings.TrimRight(ev.Data.Lines.Text, "\r\n")
		idx := min(ev.Data.Submatches[0].Start, len(line))
		out = append(out, contentMatch{Path: ev.Data.Path.Text, Line: ev.Data.LineNumber, Column: utf16Column(line, idx), Preview: preview(line, idx)})
		return len(out) < s.max
	})
	return out, trunc || bad, err
}

var mandatoryDirSet = func() map[string]struct{} {
	d := make(map[string]struct{}, len(mandatoryExcludeDirs))
	for _, n := range mandatoryExcludeDirs {
		d[n] = struct{}{}
	}
	return d
}()

// walkFiles calls fn with each regular file's absolute and root-relative (slash) path until fn returns false or ctx ends;
// the result is true when the walk stopped short for ctx or skipped an entry it could not read.
func walkFiles(ctx context.Context, s textSearch, fn func(abs, rel string) bool) (cut bool) {
	_ = filepath.WalkDir(s.root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			cut = true // unreadable entries are skipped, not fatal
			return nil
		}
		if ctx.Err() != nil {
			cut = true
			return ctx.Err()
		}
		rel, rerr := filepath.Rel(s.root, p)
		if rerr != nil || rel == "." {
			return nil
		}
		if !utf8.ValidString(rel) { // the JSON answer cannot carry it
			cut = true
			if d.IsDir() {
				return filepath.SkipDir
			}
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
		out = append(out, rel)
		trunc = len(out) >= s.max
		return !trunc
	})
	return out, trunc || cut
}

// readLine returns the next line without its terminator; tooLong lines are consumed to their end and returned empty.
func readLine(br *bufio.Reader, limit int) (line []byte, tooLong bool, err error) {
	for {
		frag, more, e := br.ReadLine()
		if e != nil {
			return nil, false, e
		}
		if !tooLong && len(line)+len(frag) > limit {
			tooLong, line = true, nil
		}
		if !tooLong {
			line = append(line, frag...)
		}
		if !more {
			return line, tooLong, nil
		}
	}
}

// utf16Column is the 1-based Monaco column of byte offset idx in line.
func utf16Column(line string, idx int) int {
	n := 0
	for _, r := range line[:idx] {
		n += len(utf16.Encode([]rune{r}))
	}
	return n + 1
}

// preview is the line from up to previewBefore characters ahead of the hit, at most previewMax characters.
func preview(line string, idx int) string {
	rs := []rune(line)
	hit := utf8.RuneCountInString(line[:idx])
	start := max(0, hit-previewBefore)
	return string(rs[start:min(len(rs), start+previewMax)])
}

// foldIndex is the byte offset in line of the first match of the already folded needle, ignoring case.
func foldIndex(line, needle string) int {
	var hay strings.Builder
	var offs []int // hay byte -> line byte, since folding can change a rune's length
	for i, r := range line {
		start := hay.Len()
		hay.WriteRune(unicode.ToLower(r))
		for range hay.Len() - start {
			offs = append(offs, i)
		}
	}
	if idx := strings.Index(hay.String(), needle); idx >= 0 {
		return offs[idx]
	}
	return -1
}

func goContent(ctx context.Context, s textSearch) ([]contentMatch, bool) {
	out := []contentMatch{}
	trunc, bad := false, false
	needle := s.query
	if !s.caseSensitive {
		needle = strings.Map(unicode.ToLower, needle) // simple per-rune folding; rg may fold a few letters differently
	}
	cut := walkFiles(ctx, s, func(abs, rel string) bool {
		if ctx.Err() != nil {
			return false
		}
		fi, err := os.Lstat(abs)
		if err != nil {
			bad = true
			return true
		}
		if fi.Size() > maxContentFile {
			return true
		}
		f, err := os.Open(abs)
		if err != nil {
			bad = true
			return true
		}
		defer f.Close()
		br := bufio.NewReaderSize(f, 64<<10)
		if head, _ := br.Peek(binarySniff); bytes.IndexByte(head, 0) >= 0 {
			return true
		}
		for n := 1; ; n++ {
			b, long, err := readLine(br, maxContentLine)
			if err != nil && (err != io.EOF || len(b) == 0) {
				bad = bad || err != io.EOF
				return true
			}
			if long {
				continue
			}
			line := string(b)
			idx := strings.Index(line, needle)
			if !s.caseSensitive {
				idx = foldIndex(line, needle)
			}
			if idx < 0 {
				continue
			}
			out = append(out, contentMatch{Path: rel, Line: n, Column: utf16Column(line, idx), Preview: preview(line, idx)})
			if len(out) >= s.max {
				trunc = true
				return false
			}
		}
	})
	return out, trunc || cut || bad
}
