package tmux

import (
	"context"
	"testing"
	"time"
)

// ReadWaitDelay exposes readWaitDelay so the deadline tests can bound how long
// a killed read may take to return.
const ReadWaitDelay = readWaitDelay

// ActivePaneMetadataFormat exposes the combined display-message format so a
// test can pin which fields go through tmux's TAB substitution.
const ActivePaneMetadataFormat = activePaneMetadataFormat

// ActivePaneMetadataPerField exposes the per-field fallback read so tests can
// assert the combined read is equivalent to it.
func (r *RealExecutor) ActivePaneMetadataPerField(ctx context.Context, sessionName string) (TmuxPaneMetadata, error) {
	return r.activePaneMetadataPerField(ctx, sessionName)
}

// SetServerStateTimeout shortens the `tmux info` deadline ServerState runs
// under, for the hung-probe test; the previous value is restored at cleanup.
func SetServerStateTimeout(t testing.TB, d time.Duration) {
	prev := serverStateTimeout
	serverStateTimeout = d
	t.Cleanup(func() { serverStateTimeout = prev })
}

// ParseShellRefusalForTest exposes the sentinel parser.
func ParseShellRefusalForTest(out string) error { return parseShellRefusal(out) }

// ShellConditionForTest exposes the server-side shell condition so a test can have a real tmux evaluate it.
func ShellConditionForTest() string { return shellCondition() }

// SetKillDeadline shortens the deadline a conditional kill runs under; the previous one is restored at cleanup.
func SetKillDeadline(t testing.TB, d time.Duration) {
	prev := killContext
	killContext = func() (context.Context, context.CancelFunc) { return context.WithTimeout(context.Background(), d) }
	t.Cleanup(func() { killContext = prev })
}

// KillDeadline is how long a conditional kill may take outside tests.
func KillDeadline() time.Duration {
	ctx, cancel := killContext()
	defer cancel()
	at, _ := ctx.Deadline()
	return time.Until(at)
}
