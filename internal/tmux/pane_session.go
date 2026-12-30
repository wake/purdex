package tmux

import (
	"context"
	"fmt"
	"strings"
)

func (r *RealExecutor) PaneSessionName(target string) (string, error) {
	return r.PaneSessionNameCtx(context.Background(), target)
}

func (r *RealExecutor) PaneSessionNameCtx(ctx context.Context, target string) (string, error) {
	out, err := r.read(ctx, "tmux.read.PaneSessionNameCtx", "display-message", "-p", "-t", target, "#{session_name}")
	if err != nil {
		if cerr := readCtxErr(ctx, "tmux display-message session_name", err); cerr != nil {
			return "", cerr
		}
		return "", fmt.Errorf("tmux display-message session_name: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

func (r *RealExecutor) PaneSessionID(ctx context.Context, target string) (string, error) {
	out, err := r.read(ctx, "tmux.read.PaneSessionID", "display-message", "-p", "-t", target, "#{session_id}")
	if err != nil {
		if cerr := readCtxErr(ctx, "tmux display-message session_id", err); cerr != nil {
			return "", cerr
		}
		return "", fmt.Errorf("tmux display-message session_id: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}
