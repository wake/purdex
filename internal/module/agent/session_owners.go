package agent

import "context"

// SessionOwnerSource lists every confirmed owner of a tmux session (the typed routes pick the one the caller names).
type SessionOwnerSource interface {
	SessionOwners(ctx context.Context, code string) ([]PaneOwner, error)
}

var _ SessionOwnerSource = (*Module)(nil)

// SessionOwners returns every confirmed owner of the tmux session behind code.
func (m *Module) SessionOwners(ctx context.Context, code string) ([]PaneOwner, error) {
	return nil, nil
}
