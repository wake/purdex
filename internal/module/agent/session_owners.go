package agent

import (
	"context"
	"slices"
)

// SessionOwnerSource lists every confirmed owner of a tmux session (the typed routes pick the one the caller names).
type SessionOwnerSource interface {
	SessionOwners(ctx context.Context, code string) ([]PaneOwner, error)
}

var _ SessionOwnerSource = (*Module)(nil)

// SessionOwners returns every confirmed owner of the tmux session behind code, most recently seen first (betterOwner): the
// first is ResolveSessionOwner's answer. A walk that could not be completed is an error, never a partial list.
func (m *Module) SessionOwners(ctx context.Context, code string) ([]PaneOwner, error) {
	res, owners := m.sessionPass(ctx, code)
	if res.Err != nil {
		return nil, res.Err
	}
	slices.SortFunc(owners, func(a, b PaneOwner) int {
		if betterOwner(a, b) {
			return -1
		}
		return 1
	})
	return owners, nil
}

// sessionPass is one owner pass over one session, under one deadline that bounds the whole request.
func (m *Module) sessionPass(ctx context.Context, code string) (OwnerResult, []PaneOwner) {
	if m.frames == nil || m.tmux == nil || code == "" {
		return OwnerResult{}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, provenanceTimeout)
	defer cancel()

	pass := m.NewOwnerPass(nil).(*ownerPass)
	pass.Resolve(ctx, code)
	res := pass.Confirm(ctx)[code]
	return res, pass.ConfirmedOwners(code)
}
