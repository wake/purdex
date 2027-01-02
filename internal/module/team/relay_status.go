package teammod

import (
	"context"

	"github.com/wake/purdex/internal/team"
)

// memberStatuses reads the agent status of local members, which the agent module holds by tmux session name. The registry keeps the
// name a session had when its agent started, so the name is asked from tmux (#4704). One registry read and one pane listing serve
// every member of a sweep.
type memberStatuses struct {
	m       *Module
	origins map[string]team.Origin
	err     error // the registry could not be read
	gen     *generationMemo
}

// memberStatusesOf prepares the readings of sids (none: no read). The tmux budget starts after the registry read; cancel ends it.
func (m *Module) memberStatusesOf(sids []string) (*memberStatuses, context.CancelFunc) {
	s := &memberStatuses{m: m}
	if len(sids) > 0 {
		s.origins, s.err = m.origins.ResolveOriginsBySession(sids)
	}
	ctx, cancel := context.WithTimeout(m.stopCtx, originProbeTimeout)
	s.gen = &generationMemo{m: m, ctx: ctx}
	return s, cancel
}

// of is the member's status; known is false when there is none. sure is false when that cannot be told: the registry or tmux did not
// answer, or the session was renamed and the agent module holds nothing under the new name (a rename made in tmux itself does not
// move the status; the member's next event does). The name it had before is not asked about: another session may have it by now.
func (s *memberStatuses) of(mr memberRow) (status string, known, sure bool) {
	if s.err != nil {
		return "", false, false
	}
	o, live := s.origins[mr.SessionID]
	if !live && !s.m.sessionGone("the status of member "+mr.Ref, mr.SessionID) {
		return "", false, false // its registry file cannot be verified
	}
	name, sure := s.gen.nameOf(o)
	switch {
	case !sure:
		return "", false, false
	case name == "": // it is in no tmux pane now
		status, known = s.m.status.AgentStatus(mr.TmuxSession)
		return status, known, true
	}
	if status, known = s.m.status.AgentStatus(name); known {
		return status, true, true
	}
	// A rename after the listing has moved the status away from name: look at the name once more.
	again := &generationMemo{m: s.m, ctx: s.gen.ctx, val: s.gen.val}
	now, ok := again.nameOf(o)
	return "", false, ok && now == name && name == tmuxName(o.Tmux)
}
