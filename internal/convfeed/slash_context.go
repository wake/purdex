package convfeed

import "context"

// SlashContext is what is needed to ask for the command list of a worker execution.
type SlashContext struct {
	Cwd string // may be empty
	// InheritsSettings: the execution's profile loads the person's settings sources. Confined: it has no commands.
	InheritsSettings, Confined bool
}

// SlashContextSource is the second thing the ExecOwnerKey service answers; ok is false for no such Claude execution.
type SlashContextSource interface {
	SlashContext(ctx context.Context, execID string) (SlashContext, bool, error)
}
