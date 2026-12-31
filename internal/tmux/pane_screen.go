package tmux

import (
	"context"
	"fmt"
	"strings"
)

// PaneScreen is PaneIdentity and the pane's visible text, without colours, from one tmux invocation: a server that restarted cannot put
// another pane's text under the identity. The child is killed when ctx ends. It is not part of Executor (reached by type assertion, as
// Control is).
func (r *RealExecutor) PaneScreen(ctx context.Context, target, option string) (PaneIdentity, string, error) {
	args, err := paneIdentityArgs(target, option)
	if err != nil {
		return PaneIdentity{}, "", err
	}
	// Two commands in one list, so not over the control connection, which answers one command at a time.
	out, err := boundedRead(ctx, "tmux.read.PaneScreen", append(args, ";", "capture-pane", "-p", "-t", target)...).Output()
	if err != nil {
		if cerr := readCtxErr(ctx, "tmux capture-pane", err); cerr != nil {
			return PaneIdentity{}, "", cerr
		}
		return PaneIdentity{}, "", identityReadErr(err)
	}
	line, screen, _ := strings.Cut(string(out), "\n")
	id, err := parsePaneIdentity(line)
	if err != nil { // not err itself: it quotes what it read
		return PaneIdentity{}, "", fmt.Errorf("tmux: pane %s: unreadable identity", target)
	}
	return id, screen, nil
}

// PaneScreen is the fake's PaneIdentity with SetPaneContent's text.
func (f *FakeExecutor) PaneScreen(ctx context.Context, target, option string) (PaneIdentity, string, error) {
	id, err := f.PaneIdentity(ctx, target, option)
	if err != nil {
		return PaneIdentity{}, "", err
	}
	screen, err := f.CapturePaneContent(target, 0)
	return id, screen, err
}
