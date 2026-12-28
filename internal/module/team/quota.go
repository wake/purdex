package teammod

import (
	"errors"
	"fmt"
)

// The chain root of a session (docs/specs/2026-10-09-relay-quota-spec-plan.md §3.1). The relay quota that used to hang
// on it is retired (phase 7): nothing reads or writes the old quota table of an older database.

// ErrLineageCycle is a session_lineage that loops (impossible by construction, guarded anyway).
var ErrLineageCycle = errors.New("session_lineage has a cycle")

// RootsOf is the root of each session's chain, for many sessions at once (the roster's build, every liveness tick):
// ONE read of session_lineage however many sessions and however deep their chains, resolved in memory with a visited
// set (a lineage row per relay ever made is small). A session never relayed is its own root; one whose chain loops is
// left out and the first such error is returned with what was read.
func (s *Store) RootsOf(sids []string) (map[string]string, error) {
	parent := map[string]string{}
	rows, err := s.db.Query(`SELECT session_id, predecessor_session_id FROM session_lineage`)
	if err != nil {
		return nil, fmt.Errorf("read lineage: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var sid, pred string
		if err := rows.Scan(&sid, &pred); err != nil {
			return nil, fmt.Errorf("read lineage: %w", err)
		}
		parent[sid] = pred
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read lineage: %w", err)
	}
	roots := make(map[string]string, len(sids))
	var firstErr error
	for _, sid := range sids {
		if _, done := roots[sid]; done || sid == "" {
			continue
		}
		seen := map[string]struct{}{sid: {}}
		cur := sid
		for {
			p, ok := parent[cur]
			if !ok {
				break
			}
			if _, dup := seen[p]; dup {
				if firstErr == nil {
					firstErr = fmt.Errorf("chain root of %s: %w (at %s)", sid, ErrLineageCycle, p)
				}
				cur = ""
				break
			}
			seen[p] = struct{}{}
			cur = p
		}
		if cur != "" {
			roots[sid] = cur
		}
	}
	return roots, firstErr
}
