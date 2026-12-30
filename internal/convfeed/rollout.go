package convfeed

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/transcriptpath"
)

// ErrUnsupportedFormat: the session's rollout is there, in a form that cannot be read (not paginated, or compressed).
var ErrUnsupportedFormat = errors.New("convfeed: transcript format not supported")

// maxHeadBytes is how far into a rollout its first row must end.
const maxHeadBytes = 1 << 20

// RolloutResolver turns a Codex session id into its open rollout file under <Home>/.codex.
type RolloutResolver struct {
	Home   string // the home directory holding .codex
	Owners OwnerLookup

	MaxLookupDirs int           // zero: DefaultLookupDirs
	LookupTime    time.Duration // zero: DefaultLookupTime

	// afterCheck runs between a candidate's containment check and its open (tests swap a directory there).
	afterCheck func()
	maxEntries int // directory entries one scan reads; zero: defaultMaxEntries (tests lower it)
	// onDir runs before each directory the scan opens (tests cancel the request mid-scan).
	onDir func()
}

// rolloutRoot is one of the two directories rollouts live under: as named from Home, and symlink-resolved.
type rolloutRoot struct {
	raw, real string
	depth     int // levels of date directories above the files
}

type rolloutCandidate struct {
	root, path string
	modTime    time.Time
}

func (r *RolloutResolver) roots() (roots []rolloutRoot) {
	for _, d := range []struct {
		name  string
		depth int
	}{{"archived_sessions", 0}, {"sessions", 3}} {
		raw := filepath.Join(r.Home, ".codex", d.name)
		if real, err := filepath.EvalSymlinks(raw); err == nil {
			roots = append(roots, rolloutRoot{raw, real, d.depth})
		}
	}
	return roots
}

// Resolve returns the current Source of the session, with its file open: the caller closes Source.Closer. The live
// pane's reported path comes first, then the newest matching file of a bounded scan of both roots.
func (r *RolloutResolver) Resolve(ctx context.Context, sessionID string) (Source, error) {
	roots := r.roots()
	if !validSessionID(sessionID) || len(roots) == 0 {
		return Source{}, ErrNotFound
	}

	readAt := time.Now() // before the lookup: any reading taken after this is newer
	var owner *Owner
	status := "ended"
	if r.Owners != nil {
		owners, err := r.Owners.LiveSessions(ctx, sessionID)
		switch {
		case err != nil:
			status = "unknown"
		case len(owners) > 0:
			o := newestOwner(owners)
			owner, status = &o, o.Status
		}
	}

	finish := func(f *os.File, path string) (Source, error) {
		identity, err := identityOf(f)
		if err != nil {
			f.Close()
			return Source{}, ErrNotFound
		}
		s := Source{File: osFile{f}, Identity: identity, Closer: f, Status: status, StatusAt: readAt, Path: path}
		if owner != nil {
			s.Live, s.Backend, s.FrameID = true, "terminal", owner.FrameID
		}
		return s, nil
	}

	if owner != nil && owner.TranscriptPath != "" {
		// Not EvalSymlinks of the whole path: a link inside a root must be refused, by the open.
		p := filepath.Clean(owner.TranscriptPath)
	hook:
		for _, root := range roots {
			for _, base := range []string{root.raw, root.real} {
				rel, under := strings.CutPrefix(p, base+string(filepath.Separator))
				if !under || !isRolloutName(filepath.Base(p), sessionID+".jsonl") {
					continue
				}
				path := filepath.Join(root.real, rel)
				if f, err := r.try(ctx, root.real, path, sessionID); err != nil {
					return Source{}, err
				} else if f != nil {
					return finish(f, path)
				}
				break hook
			}
		}
	}

	found, compressed := r.scan(ctx, roots, sessionID)
	slices.SortStableFunc(found, func(a, b rolloutCandidate) int { return b.modTime.Compare(a.modTime) })
	for _, c := range found {
		if f, err := r.try(ctx, c.root, c.path, sessionID); err != nil {
			return Source{}, err
		} else if f != nil {
			return finish(f, c.path)
		}
	}
	if err := ctx.Err(); err != nil { // the request ended during the scan: that is not "no such conversation"
		return Source{}, err
	}
	if compressed {
		return Source{}, ErrUnsupportedFormat
	}
	return Source{}, ErrNotFound
}

// try opens path under root and checks that it is this session's rollout. No file and no error: it is not, look on.
func (r *RolloutResolver) try(ctx context.Context, root, path, sessionID string) (*os.File, error) {
	if r.afterCheck != nil {
		r.afterCheck()
	}
	f, err := transcriptpath.Open(root, path)
	if err != nil {
		return nil, ctx.Err()
	}
	var row struct {
		Type    string `json:"type"`
		Payload struct {
			ID          string `json:"id"` // not session_id: a subagent's file has its parent's there
			HistoryMode string `json:"history_mode"`
		} `json:"payload"`
	}
	line, err := bufio.NewReader(io.NewSectionReader(f, 0, maxHeadBytes)).ReadBytes('\n')
	ours := err == nil && json.Unmarshal(line, &row) == nil && row.Type == "session_meta" && row.Payload.ID == sessionID
	switch err = ctx.Err(); {
	case err != nil || !ours:
	case row.Payload.HistoryMode != "paginated":
		err = ErrUnsupportedFormat
	default:
		return f, nil
	}
	f.Close()
	return nil, err
}

// isRolloutName reports whether name is rollout-<anything>-<suffix>.
func isRolloutName(name, suffix string) bool {
	rest, ok := strings.CutPrefix(name, "rollout-")
	return ok && strings.HasSuffix(rest, "-"+suffix)
}

// scan lists the files named after the session: archived_sessions, then the date directories of sessions, newest first.
// compressed reports a .jsonl.zst among them. Stopped at a bound or by ctx, it returns what it had collected. It leaves
// no file open; the names it lists are only trusted once transcriptpath.Open has opened them.
func (r *RolloutResolver) scan(ctx context.Context, roots []rolloutRoot, sessionID string) (found []rolloutCandidate, compressed bool) {
	dirs, entries, limit := r.MaxLookupDirs, r.maxEntries, r.LookupTime
	if dirs <= 0 {
		dirs = DefaultLookupDirs
	}
	if entries <= 0 {
		entries = defaultMaxEntries
	}
	if limit <= 0 {
		limit = DefaultLookupTime
	}
	tctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()

	name := sessionID + ".jsonl"
	// walk reports false when a bound is reached and nothing more is to be read.
	var walk func(root, dir string, depth int) bool
	walk = func(root, dir string, depth int) bool {
		if tctx.Err() != nil || dirs <= 0 {
			return false
		}
		dirs--
		if r.onDir != nil {
			r.onDir()
		}
		d, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return true
		}
		defer d.Close()
		width := 2 // MM and DD
		if depth == 3 {
			width = 4
		}
		var subdirs []string
		for {
			list, rerr := d.ReadDir(256)
			for _, de := range list {
				if tctx.Err() != nil || entries <= 0 {
					return false
				}
				entries--
				n := de.Name()
				switch {
				case depth > 0:
					if de.IsDir() && len(n) == width && strings.Trim(n, "0123456789") == "" {
						subdirs = append(subdirs, n)
					}
				case de.Type().IsRegular() && (isRolloutName(n, name) || isRolloutName(n, name+".zst")):
					p := filepath.Join(dir, n)
					f, err := transcriptpath.Open(root, p)
					if err != nil {
						continue
					}
					fi, err := f.Stat()
					f.Close()
					if strings.HasSuffix(n, ".zst") {
						compressed = true
					} else if err == nil {
						found = append(found, rolloutCandidate{root, p, fi.ModTime()})
					}
				}
			}
			if rerr != nil {
				break
			}
		}
		slices.Sort(subdirs)
		for _, s := range slices.Backward(subdirs) {
			if !walk(root, filepath.Join(dir, s), depth-1) {
				return false
			}
		}
		return true
	}
	for _, root := range roots {
		if !walk(root.real, root.real, root.depth) {
			break
		}
	}
	return found, compressed
}
