package git

import (
	"strconv"
	"strings"
)

// file is one changed file. The modes and the old oid are not part of the response: the file endpoint (phase 2) reads them back.
type file struct {
	Path    string `json:"path"`
	OldPath string `json:"old_path,omitempty"`
	Status  string `json:"status"`
	Added   *int   `json:"added"`
	Removed *int   `json:"removed"`
	Binary  bool   `json:"binary,omitempty"`

	oldMode, newMode, oldOID string
}

// parseDiff reads `git diff --raw --numstat -z -M --no-abbrev`: every raw record first, every numstat record after, NUL separated.
// A record cut off at the end (the output limit) is dropped. Records are merged on the new path.
func parseDiff(out []byte) []*file {
	toks := strings.Split(string(out), "\x00")
	byPath := map[string]*file{}
	var order []*file
	get := func(p string) *file {
		f := byPath[p]
		if f == nil {
			f = &file{Path: p}
			byPath[p] = f
			order = append(order, f)
		}
		return f
	}
	for i := 0; i < len(toks); {
		t := toks[i]
		if strings.HasPrefix(t, ":") {
			meta := strings.Fields(t)
			if len(meta) < 5 {
				break
			}
			n := 1
			if c := meta[4][0]; c == 'R' || c == 'C' {
				n = 2
			}
			if i+n >= len(toks) {
				break // cut off
			}
			path := toks[i+n]
			f := get(path)
			if n == 2 {
				f.OldPath = toks[i+1]
			}
			st := map[byte]string{'M': "modified", 'T': "modified", 'A': "added", 'D': "deleted", 'R': "renamed", 'U': "conflicted"}[meta[4][0]]
			if f.Status != "conflicted" && st != "" {
				f.Status = st
			}
			f.oldMode, f.newMode, f.oldOID = strings.TrimPrefix(meta[0], ":"), meta[1], meta[2]
			i += n + 1
			continue
		}
		parts := strings.SplitN(t, "\t", 3)
		if len(parts) < 3 {
			i++ // the empty tail
			continue
		}
		path, n := parts[2], 0 // a plain record is one token, a rename's is three
		if path == "" {        // a rename: the path column is empty, the two paths follow
			if i+2 >= len(toks) {
				break
			}
			path, n = toks[i+2], 2
		}
		f := get(path)
		if parts[0] == "-" {
			f.Binary = true
		} else if a, err := strconv.Atoi(parts[0]); err == nil {
			r, _ := strconv.Atoi(parts[1])
			f.Added, f.Removed = &a, &r
		}
		i += n + 1
	}
	kept := order[:0]
	for _, f := range order {
		if f.Status != "" { // a numstat record whose raw record was cut off
			kept = append(kept, f)
		}
	}
	return kept
}
