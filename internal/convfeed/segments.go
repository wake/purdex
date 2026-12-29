package convfeed

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/transcriptpath"
)

// Claude Code usually moves a session's transcript when its working directory changes. Sometimes it starts a new file
// in the new directory instead and leaves the old one behind, later renamed "<sid>.jsonl.superseded-<ms>" (#4329). The
// files found here are those earlier parts of the same conversation.

const (
	maxSegments       = 16      // earlier files used; past it the newest are kept
	stampBytes        = 1 << 20 // how far into a file its first timestamp is looked for
	defaultMaxEntries = 50_000  // directory entries one search reads, all directories together
)

// Segment is an earlier transcript file of the session, open.
type Segment struct {
	File     File
	Identity string
	Closer   io.Closer
}

func closeSegments(segs []Segment) {
	for _, s := range segs {
		s.Closer.Close()
	}
}

// hasStem reports whether name is base, or base as Claude Code renames it to make room: base + ".superseded-<digits>".
func hasStem(name, base string) bool {
	rest, ok := strings.CutPrefix(name, base)
	if !ok || rest == "" {
		return ok
	}
	n, ok := strings.CutPrefix(rest, ".superseded-")
	return ok && len(n) >= 1 && len(n) <= 20 && strings.Trim(n, "0123456789") == ""
}

// firstStamp is the time (unix ns) of the first row that has a top-level timestamp, 0 when the start of the file has none.
func firstStamp(f File) int64 {
	br := bufio.NewReader(io.NewSectionReader(f, 0, stampBytes))
	for {
		line, err := br.ReadBytes('\n')
		var row map[string]json.RawMessage // a map: struct fields would also match "Timestamp"
		if bytes.Contains(line, []byte(`"timestamp"`)) && json.Unmarshal(line, &row) == nil {
			var at time.Time
			if json.Unmarshal(row["timestamp"], &at) == nil && !at.IsZero() {
				return at.UnixNano()
			}
		}
		if err != nil {
			return 0
		}
	}
}

// errLookupBound: a search stopped at its directory, entry or time bound.
var errLookupBound = errors.New("convfeed: the search stopped at its bound")

// scanDirs calls visit with the name of each slug directory of root (depth 1, no symlinks), bounded by directory count,
// time and the context. Only directories count (files and sockets in the root cost nothing). It returns how many it
// visited, and nil, the caller's context error, errLookupBound or visit's error.
func (r *Resolver) scanDirs(ctx context.Context, root string, visit func(ctx context.Context, slug string) error) (visited int, err error) {
	maxDirs, limit := r.MaxLookupDirs, r.LookupTime
	if maxDirs <= 0 {
		maxDirs = DefaultLookupDirs
	}
	if limit <= 0 {
		limit = DefaultLookupTime
	}
	tctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	stopped := func() error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errLookupBound
	}
	d, err := os.Open(root)
	if err != nil {
		return 0, err
	}
	defer d.Close()
	for {
		if tctx.Err() != nil { // also when no entry of a batch is a directory
			return visited, stopped()
		}
		entries, rerr := d.ReadDir(256)
		for _, de := range entries {
			if !de.IsDir() {
				continue
			}
			if tctx.Err() != nil || visited >= maxDirs {
				return visited, stopped()
			}
			visited++
			if r.onDir != nil {
				r.onDir()
			}
			if tctx.Err() != nil { // ended between the check above and the visit
				return visited, stopped()
			}
			if err := visit(tctx, de.Name()); err != nil {
				if tctx.Err() != nil {
					return visited, stopped()
				}
				return visited, err
			}
		}
		if tctx.Err() != nil { // the last visit may have run past the bound
			return visited, stopped()
		}
		if rerr != nil { // io.EOF, or an unreadable directory: nothing more to visit
			return visited, nil
		}
	}
}

// openStems opens, in every slug directory, <name><rest> for each entry name that hasStem(name, base), and gives it to
// take, which owns the file. What cannot be opened safely is skipped.
func (r *Resolver) openStems(ctx context.Context, root, base, rest string, take func(f *os.File, path string)) error {
	left := r.maxEntries
	if left <= 0 {
		left = defaultMaxEntries
	}
	_, err := r.scanDirs(ctx, root, func(ctx context.Context, slug string) error {
		d, err := os.OpenFile(filepath.Join(root, slug), os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return nil
		}
		defer d.Close()
		for {
			names, rerr := d.Readdirnames(256)
			if left -= len(names); left < 0 {
				return errLookupBound
			}
			for _, name := range names {
				if !hasStem(name, base) {
					continue
				}
				if ctx.Err() != nil {
					return ctx.Err()
				}
				p := filepath.Join(root, slug, name) + rest
				if f, oerr := transcriptpath.Open(root, p); oerr == nil {
					take(f, p)
				}
			}
			if rerr != nil {
				return nil
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
		}
	})
	return err
}

// part is an open file with the time of its first row (0: none found).
type part struct {
	f        *os.File
	path     string
	identity string
	at       int64
}

func newPart(f *os.File, path string) part {
	id, _ := identityOf(f) // "" when it cannot be told: add refuses it
	return part{f, path, id, firstStamp(osFile{f})}
}

// parts keeps open files in the order of their first rows, each file once and at most maxSegments of them.
type parts []part

func (ps *parts) add(n part) {
	if n.identity == "" || slices.ContainsFunc(*ps, func(p part) bool { return p.identity == n.identity }) {
		n.f.Close()
		return
	}
	*ps = append(*ps, n)
	slices.SortStableFunc(*ps, func(a, b part) int { return cmp.Or(cmp.Compare(a.at, b.at), strings.Compare(a.path, b.path)) })
	if len(*ps) > maxSegments {
		(*ps)[0].f.Close()
		*ps = slices.Delete(*ps, 0, 1)
	}
}

func (ps parts) close() {
	for _, p := range ps {
		p.f.Close()
	}
}

// Earlier finds the transcript files that hold the conversation before cur, oldest first: files of the same session
// whose first row is older than cur's. The caller closes them. A file that started later (the session was resumed from
// its old directory, and both files went on) is not part of the story. A search that stops at a bound finds nothing; only
// the end of the caller's context is an error.
func (r *Resolver) Earlier(ctx context.Context, sessionID string, cur Source) ([]Segment, error) {
	root, err := transcriptpath.Root(r.Home)
	if err != nil {
		return nil, nil
	}
	start := firstStamp(cur.File)
	var ps parts
	err = r.openStems(ctx, root, sessionID+".jsonl", "", func(f *os.File, path string) {
		p := newPart(f, path)
		if p.identity == cur.Identity || p.at == 0 || p.at >= start {
			f.Close()
			return
		}
		ps.add(p)
	})
	if err != nil {
		ps.close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		log.Printf("[convfeed] the search for earlier transcript files stopped before its end: none are used")
		return nil, nil
	}
	segs := make([]Segment, len(ps))
	for i, p := range ps {
		segs[i] = Segment{File: osFile{p.f}, Identity: p.identity, Closer: p.f}
	}
	return segs, nil
}

// OpenSubagent opens a subagent's own transcript, `<session_id>/subagents/agent-<agent_id>.jsonl`; transcript is the
// path Resolve gave for the session. An agent that went on after its session moved has a part in each directory (#4329),
// a set-aside one under "<session_id>.superseded-<ms>": they are read one after another, oldest first. agentID must
// already have passed ccnorm.ValidAgentID. Any failure to find or safely open a file is ErrNotFound (never a path).
func (r *Resolver) OpenSubagent(ctx context.Context, transcript, sessionID, agentID string) (io.ReadCloser, error) {
	root, err := transcriptpath.Root(r.Home)
	if err != nil {
		return nil, ErrNotFound
	}
	rest := filepath.Join(string(filepath.Separator), "subagents", "agent-"+agentID+".jsonl")
	var ps parts
	// the one beside the current transcript first: a search that stops at a bound must not lose it
	beside := filepath.Join(filepath.Dir(transcript), sessionID) + rest
	if f, oerr := transcriptpath.Open(root, beside); oerr == nil {
		ps.add(newPart(f, beside))
	}
	err = r.openStems(ctx, root, sessionID, rest, func(f *os.File, path string) { ps.add(newPart(f, path)) })
	if ctx.Err() != nil {
		ps.close()
		return nil, ctx.Err()
	}
	if err != nil {
		log.Printf("[convfeed] the search for a subagent's transcript files stopped before its end")
	}
	if len(ps) == 0 {
		return nil, ErrNotFound
	}
	return newJoined(ps), nil
}

// joined reads the parts one after another and closes them all.
type joined struct {
	io.Reader
	parts parts
}

func newJoined(ps parts) *joined {
	rs := make([]io.Reader, len(ps))
	for i, p := range ps {
		rs[i] = p.f
		if i < len(ps)-1 {
			rs[i] = &wholeLines{r: p.f, last: '\n'}
		}
	}
	return &joined{io.MultiReader(rs...), ps}
}

func (j *joined) Close() error {
	j.parts.close()
	return nil
}

// wholeLines is r with a newline added when what was read does not end with one: a row cut short must not swallow the
// first row of the next part.
type wholeLines struct {
	r    io.Reader
	last byte // the last byte handed out
}

func (w *wholeLines) Read(p []byte) (int, error) {
	n, err := w.r.Read(p)
	if n > 0 {
		w.last = p[n-1]
		return n, nil // an error with data comes again with the next read
	}
	if err == io.EOF && w.last != '\n' && len(p) > 0 {
		p[0], w.last = '\n', '\n'
		return 1, nil
	}
	return 0, err
}
