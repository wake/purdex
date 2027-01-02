package nex

import (
	"context"
	"errors"

	"lab.protype.tw/wake/nexen/sandbox"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/convfeed"
)

var _ convfeed.SlashContextSource = (*Module)(nil)

// SlashContext reads the execution's row for the command list of its conversation; ok is false when there is no such
// Claude execution, or none that can run.
func (m *Module) SlashContext(ctx context.Context, execID string) (convfeed.SlashContext, bool, error) {
	row, err := m.getExecution(ctx, execID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return convfeed.SlashContext{}, false, nil
	case err != nil:
		return convfeed.SlashContext{}, false, err
	case row.Provider != "claude" || row.State == store.StateRejected: // a rejected row may name a directory no agent may run in
		return convfeed.SlashContext{}, false, nil
	}
	profile, known := sandbox.Lookup(row.EffectiveProfile)
	if !known { // no turn of it can start
		return convfeed.SlashContext{}, false, nil
	}
	return convfeed.SlashContext{Cwd: row.Cwd, InheritsSettings: sandbox.InheritsSettings(row.EffectiveProfile), Confined: profile.Confined}, true, nil
}
