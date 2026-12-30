package convfeed

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/transcriptpath"
)

// ErrNotFound: no source yields a transcript for the session (a containment failure is the same answer: the path is
// never leaked).
var ErrNotFound = errors.New("convfeed: conversation not found")

const (
	// DefaultLookupDirs bounds the slug directories the last-resort lookup visits.
	DefaultLookupDirs = 2000
	// DefaultLookupTime bounds the last-resort lookup.
	DefaultLookupTime = time.Second
)

// Owner is a live pane the agent module confirmed to run the session.
type Owner struct {
	TranscriptPath string // reported by the pane's hook; may be empty
	Status         string // the pane's light: running | waiting | idle | error
	SeenAt         int64  // when the pane was last seen; the largest wins among several
	FrameID        string // the owning frame, so a cheap light lookup can follow the frame that was confirmed
	Backend        string // "terminal" (empty means the same) | "execution"
}

// ExecLookup finds the live execution that runs a session (a headless worker): its owner carries Backend
// "execution", the worker's light as Status and the row's transcript path. ok false means none; an error means "could
// not tell". It is asked only when no terminal pane owns the session and that lookup succeeded.
type ExecLookup interface {
	LiveExecution(ctx context.Context, sessionID string) (Owner, bool, error)
}

// OwnerLookup finds the confirmed live panes of a session. An error means "could not tell", not "none".
type OwnerLookup interface {
	LiveSessions(ctx context.Context, sessionID string) ([]Owner, error)
}

// IndexLookup finds the transcript path the conversation index recorded for a session.
type IndexLookup interface {
	TranscriptPath(ctx context.Context, sessionID string) (path string, ok bool, err error)
}

// Resolver turns a session id into an open transcript.
type Resolver struct {
	Home   string // the home directory holding .claude/projects
	Owners OwnerLookup
	Index  IndexLookup
	// ExecOwners is optional: without it only terminal panes own a session.
	ExecOwners ExecLookup

	// Lifetime gives the context that ends a read of several files when the daemon stops (Source.Lifetime); optional.
	Lifetime func() context.Context

	MaxLookupDirs int           // zero: DefaultLookupDirs
	LookupTime    time.Duration // zero: DefaultLookupTime

	// afterCheck runs between a candidate's containment check and its open (tests swap a directory there).
	afterCheck func()
	maxEntries int // directory entries a search for earlier files reads; zero: defaultMaxEntries (tests lower it)
	// onDir runs before each directory the lookup opens (tests cancel the request mid-scan).
	onDir func()
}

// Resolve returns the current Source of the session, with its file open: the caller closes Source.Closer. The order
// (spec §8.2): the live pane's reported path, the conversation index row, then a bounded lookup of
// <slug>/<session_id>.jsonl across the projects root. A candidate that is missing or fails containment is skipped.
// An owner lookup that errors is not an error: the answer carries Status "unknown" and the search goes on.
func (r *Resolver) Resolve(ctx context.Context, sessionID string) (Source, error) {
	if !validSessionID(sessionID) {
		return Source{}, ErrNotFound
	}
	root, err := transcriptpath.Root(r.Home)
	if err != nil {
		return Source{}, ErrNotFound
	}

	readAt := time.Now() // before the lookups: any reading taken after this is newer
	var owner *Owner
	status := "ended"
	if r.Owners != nil {
		owners, oerr := r.Owners.LiveSessions(ctx, sessionID)
		switch {
		case oerr != nil:
			status = "unknown"
		case len(owners) > 0:
			o := newestOwner(owners)
			owner = &o
			status = o.Status
		case r.ExecOwners != nil:
			// no pane owns it (and the pane lookup did not fail): a live worker execution may
			x, ok, xerr := r.ExecOwners.LiveExecution(ctx, sessionID)
			switch {
			case xerr != nil:
				status = "unknown"
			case ok:
				x.Backend = "execution"
				owner = &x
				status = x.Status
			}
		}
	}

	finish := func(f *os.File, path string) (Source, error) {
		identity, ierr := identityOf(f)
		if ierr != nil {
			f.Close()
			return Source{}, ErrNotFound
		}
		s := Source{File: osFile{f}, Identity: identity, Closer: f, Status: status, StatusAt: readAt, Path: path}
		s.Earlier = func(ctx context.Context) ([]Segment, error) { return r.Earlier(ctx, sessionID, s) }
		if r.Lifetime != nil {
			s.Lifetime = r.Lifetime()
		}
		if owner != nil {
			s.Live, s.Backend, s.FrameID = true, "terminal", owner.FrameID
			if owner.Backend != "" {
				s.Backend = owner.Backend
			}
		}
		return s, nil
	}

	if owner != nil && owner.TranscriptPath != "" {
		if f, p := r.openCandidate(root, owner.TranscriptPath, sessionID); f != nil {
			return finish(f, p)
		}
	}
	if r.Index != nil {
		p, ok, ierr := r.Index.TranscriptPath(ctx, sessionID)
		if ierr == nil && ok && p != "" {
			if f, rp := r.openCandidate(root, p, sessionID); f != nil {
				return finish(f, rp)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return Source{}, err
	}
	if f, p, _ := r.lookup(ctx, root, sessionID); f != nil {
		return finish(f, p)
	}
	if err := ctx.Err(); err != nil { // the request ended during the scan: that is not "no such conversation"
		return Source{}, err
	}
	return Source{}, ErrNotFound
}

// validSessionID: an id that can be part of a file name.
func validSessionID(id string) bool {
	return id != "" && id != "." && id != ".." && !strings.ContainsAny(id, `/\`)
}

// newestOwner is the owner seen last; of two seen at the same time, the later one. owners is not empty.
func newestOwner(owners []Owner) Owner {
	o := owners[0]
	for _, c := range owners[1:] {
		if c.SeenAt >= o.SeenAt {
			o = c
		}
	}
	return o
}

// openCandidate checks a path that came from outside (a hook, the index): it must exist, resolve to a regular .jsonl
// file under the symlink-resolved root; then it is opened by the descriptor-relative walk, so a directory swapped for
// a symlink after the check is refused at that component. nil when the candidate is not usable.
func (r *Resolver) openCandidate(root, path, sessionID string) (*os.File, string) {
	path = filepath.Clean(path)
	// A transcript is named after its session: an owner or index answer that points at another file (stale,
	// mismatched) is not this conversation, and the search goes on.
	if filepath.Base(path) != sessionID+".jsonl" {
		return nil, ""
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, ""
	}
	// the same rule after symlinks: a link named like this session that leads to another session's file is not it
	if !strings.HasPrefix(resolved, root+string(filepath.Separator)) || filepath.Base(resolved) != sessionID+".jsonl" {
		return nil, ""
	}
	if r.afterCheck != nil {
		r.afterCheck()
	}
	f, err := transcriptpath.Open(root, resolved)
	if err != nil {
		return nil, ""
	}
	return f, resolved
}

// lookup searches <slug>/<session_id>.jsonl across the root's slug directories (scanDirs) and returns the one modified
// last, as the conversation list does: a session that moved can leave an older file of the same name behind (#4329).
// Stopped at a bound, it returns the newest found so far. It also returns how many directories it visited (tests check
// the bound; the directory order is the file system's).
func (r *Resolver) lookup(ctx context.Context, root, sessionID string) (best *os.File, path string, visited int) {
	var newest time.Time
	visited, _ = r.scanDirs(ctx, root, func(_ context.Context, slug string) error {
		p := filepath.Join(root, slug, sessionID+".jsonl")
		f, err := transcriptpath.Open(root, p)
		if err != nil {
			return nil
		}
		fi, err := f.Stat()
		if err != nil || best != nil && !fi.ModTime().After(newest) {
			f.Close()
			return nil
		}
		if best != nil {
			best.Close()
		}
		best, path, newest = f, p, fi.ModTime()
		return nil
	})
	if best != nil && ctx.Err() != nil { // the request ended mid-scan: half an answer may name the older file
		best.Close()
		return nil, "", visited
	}
	return best, path, visited
}

// osFile adapts an *os.File to File.
type osFile struct{ *os.File }

func (f osFile) Size() (int64, error) {
	fi, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return fi.Size(), nil
}

// identityOf is device:inode of the open file: it changes when the path now resolves to another file.
func identityOf(f *os.File) (string, error) {
	fi, err := f.Stat()
	if err != nil {
		return "", err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return "", fmt.Errorf("convfeed: no inode on this platform")
	}
	return fmt.Sprintf("%d:%d", st.Dev, st.Ino), nil
}

var _ io.Closer = (*os.File)(nil)
