package git

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"regexp"
	"sort"
	"strings"
)

const (
	maxFiles        = 1000
	maxUntrackedOne = 1 << 20
	maxUntrackedAll = 16 << 20
)

var unmergedRe = regexp.MustCompile(`(?s)^[0-7]{6} [0-9a-f]+ [123]\t(.+)$`)

var errNoBase = errors.New("git: no base")

// Status is the response of the status endpoint.
type Status struct {
	Root      string  `json:"root"`
	Branch    string  `json:"branch"`
	Scope     string  `json:"scope"`
	Rev       string  `json:"rev"`
	Base      string  `json:"base,omitempty"`
	Files     []*file `json:"files"`
	Truncated bool    `json:"truncated"`
}

func isExit(err error, code int) bool {
	var ge *gitError
	return errors.As(err, &ge) && ge.exit == code
}

// pickBase is the first of origin/HEAD's branch, origin/main, origin/master, main, master that exists (spec 3.2), as its full ref
// name and the short name shown; errNoBase when none exists.
func (r runner) pickBase(ctx context.Context, rp *repo) (ref, name string, err error) {
	out, err := r.run(ctx, "refs", rp.root, rp.env, "for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes/origin", "refs/heads/main", "refs/heads/master")
	if err != nil {
		return "", "", err
	}
	have, order := map[string]bool{}, []string{"refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"}
	for _, l := range strings.Split(string(out), "\n") {
		ref, sym, _ := strings.Cut(l, "\t")
		have[ref] = true
		if ref == "refs/remotes/origin/HEAD" && sym != "" {
			order = append([]string{sym}, order...)
		}
	}
	for _, ref := range order {
		if have[ref] {
			return ref, strings.TrimPrefix(strings.TrimPrefix(ref, "refs/remotes/"), "refs/heads/"), nil
		}
	}
	return "", "", errNoBase
}

// resolveBase is the merge base of HEAD and pickBase's branch, and that branch's short name; errNoBase when there is none or
// HEAD shares no commit with it.
func (r runner) resolveBase(ctx context.Context, rp *repo) (oid, name string, err error) {
	ref, name, err := r.pickBase(ctx, rp)
	if err != nil {
		return "", "", err
	}
	mb, err := r.run(ctx, "mergebase", rp.root, rp.env, "merge-base", "HEAD", ref)
	if isExit(err, 1) {
		return "", "", errNoBase
	}
	if err != nil {
		return "", "", err
	}
	return strings.TrimSpace(string(mb)), name, nil
}

// status compares the working tree with HEAD (uncommitted) or with the merge base (base): spec 3.2.
func (r runner) status(ctx context.Context, rp *repo, scope string) (*Status, error) {
	st := &Status{Root: rp.root, Scope: scope, Files: []*file{}}
	if b, err := r.run(ctx, "branch", rp.root, rp.env, "symbolic-ref", "--short", "-q", "HEAD"); err == nil {
		st.Branch = strings.TrimSpace(string(b))
	} else if !isExit(err, 1) { // 1: detached
		return nil, err
	}
	head, err := r.run(ctx, "head", rp.root, rp.env, "rev-parse", "--verify", "-q", "HEAD")
	unborn := isExit(err, 1)
	if err != nil && !unborn {
		return nil, err
	}
	if scope != "base" { // the App's toggle names the base; no candidate branch is not an error here
		if _, st.Base, err = r.pickBase(ctx, rp); err != nil && !errors.Is(err, errNoBase) {
			return nil, err
		}
	}
	switch {
	case scope == "base" && unborn:
		return nil, errNoBase
	case scope == "base":
		if st.Rev, st.Base, err = r.resolveBase(ctx, rp); err != nil {
			return nil, err
		}
	case unborn:
		// the empty tree's oid depends on the repo's hash (sha1 or sha256)
		empty, err := r.run(ctx, "emptytree", rp.root, rp.env, "hash-object", "-t", "tree", "--stdin")
		if err != nil {
			return nil, err
		}
		st.Rev = strings.TrimSpace(string(empty))
	default:
		st.Rev = strings.TrimSpace(string(head))
	}
	diff, err := r.run(ctx, "diff", rp.root, rp.env, append(append([]string{}, diffFixed...), "--raw", "--numstat", "-z", "-M", "--no-abbrev", st.Rev)...)
	if errors.Is(err, errOutputLimit) {
		st.Truncated, err = true, nil
	}
	if err != nil {
		return nil, err
	}
	st.Files = parseDiff(diff)
	others, err := r.run(ctx, "untracked", rp.root, rp.env, "ls-files", "--others", "--unmerged", "--exclude-standard", "-z")
	if errors.Is(err, errOutputLimit) {
		st.Truncated, err = true, nil
	}
	if err != nil {
		return nil, err
	}
	byPath := map[string]*file{}
	for _, f := range st.Files {
		byPath[f.Path] = f
	}
	for _, p := range completeRecords(others) {
		if m := unmergedRe.FindStringSubmatch(p); m != nil { // git diff <tree> does not say "unmerged": the index does
			if f := byPath[m[1]]; f != nil {
				f.Status = "conflicted"
			} else {
				f = &file{Path: m[1], Status: "conflicted"}
				byPath[m[1]] = f
				st.Files = append(st.Files, f)
			}
		} else if p != "" && !strings.HasSuffix(p, "/") { // a trailing slash is an embedded repo
			if f := byPath[p]; f != nil { // out of the index, still in the tree: git diff called it deleted
				f.Status, f.Added, f.Removed = "modified", nil, nil
				continue
			}
			st.Files = append(st.Files, &file{Path: p, Status: "untracked"})
		}
	}
	sort.Slice(st.Files, func(i, j int) bool { return st.Files[i].Path < st.Files[j].Path })
	if len(st.Files) > maxFiles {
		st.Files, st.Truncated = st.Files[:maxFiles], true
	}
	countUntracked(ctx, rp.root, st.Files)
	if ctx.Err() != nil {
		return nil, errTimeout
	}
	return st, nil
}

// completeRecords splits NUL-terminated output; a last piece without its NUL was cut off by the output limit and is dropped.
func completeRecords(out []byte) []string {
	s := string(out)
	return strings.Split(s[:strings.LastIndexByte(s, 0)+1], "\x00")
}

// countUntracked fills in the lines of the untracked files; what is not a plain small file stays null (spec 3.2). A symlink is one line.
func countUntracked(ctx context.Context, root string, files []*file) {
	rt, err := os.OpenRoot(root)
	if err != nil {
		return
	}
	defer rt.Close()
	budget := int64(maxUntrackedAll)
	for _, f := range files {
		if ctx.Err() != nil {
			return
		}
		if f.Status != "untracked" {
			continue
		}
		fi, err := rt.Lstat(f.Path)
		if err != nil {
			continue
		}
		n := 1
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
		case fi.Mode().IsRegular():
			data, ok := readCapped(rt, f.Path, min(maxUntrackedOne, budget))
			budget -= int64(len(data))
			if !ok {
				continue
			}
			if bytes.IndexByte(data[:min(len(data), 8000)], 0) >= 0 {
				f.Binary = true
				continue
			}
			n = bytes.Count(data, []byte("\n"))
			if len(data) > 0 && data[len(data)-1] != '\n' {
				n++
			}
		default:
			continue
		}
		zero := 0
		f.Added, f.Removed = &n, &zero
	}
}

// readCapped reads a regular file of at most limit bytes. The type and the size are the opened file's, not the path's, and what was
// read is returned even when it is refused, so the caller's budget is of real reads.
func readCapped(rt *os.Root, name string, limit int64) ([]byte, bool) {
	h, fi, err := openRegular(rt, name)
	if err != nil {
		return nil, false
	}
	defer h.Close()
	if fi.Size() > limit {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(h, limit+1))
	return data, err == nil && int64(len(data)) <= limit
}
