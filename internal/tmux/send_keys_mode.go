// internal/tmux/send_keys_mode.go — the typed submit's Enter guard (K-1a-2): ONE if-shell that checks the tmux generation, that
// the target pane still belongs to the session, and that the pane is not in a mode (copy-mode would eat the keys).
package tmux

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// KeyEnter is the byte Claude Code reads as Enter.
const KeyEnter = "\r"

// KeySendNow is Ctrl+X Ctrl+S, Claude Code's own "send now" (default chat:sendNow): the queued messages go out at once and the turn
// that is running is interrupted. Both bytes travel in one send-keys; a lone Ctrl+S does nothing (measured, spec §4.1, MS2-0).
const KeySendNow = "\x18\x13"

// KeyUp is the Up arrow (ESC [ A) as Claude Code's input reads it: on an empty input it pops the queued messages (K-1b).
const KeyUp = "\x1b[A"

var (
	// ErrPaneBusy: the pane is in a mode (copy-mode, view-mode…); nothing was sent.
	ErrPaneBusy = errors.New("tmux pane is in a mode")
	// ErrGenerationMismatch: the tmux server is not the one the caller means; nothing was sent.
	ErrGenerationMismatch = errors.New("tmux generation differs")
	// ErrPaneMismatch: the pane is no longer in the session the caller means; nothing was sent.
	ErrPaneMismatch = errors.New("tmux pane is not in the session")
)

// modeRefusedSentinel starts the else branch's report; the rest are the three facts the condition looked at.
const modeRefusedSentinel = "pdx-send-refused"

// modeGuardArgs is the one invocation: then when cond holds, report otherwise.
func modeGuardArgs(paneID, cond, then, report string) []string {
	return []string{"if-shell", "-F", "-t", paneID, cond, then, report}
}

// paneGuard is what every guarded call on a pane shares: the arguments validated, and the two conditions (the server's
// generation, the pane's session).
func paneGuard(sessionID, expectedInstance, paneID string) (gen, sess string, err error) {
	if !sessionIDPattern.MatchString(sessionID) {
		return "", "", fmt.Errorf("tmux pane guard: %q is not a session id", sessionID)
	}
	if !paneIDPattern.MatchString(paneID) {
		return "", "", fmt.Errorf("tmux pane guard: %q is not a pane id", paneID)
	}
	if !instancePattern.MatchString(expectedInstance) {
		return "", "", fmt.Errorf("%w: %q", ErrUnsafeInstance, expectedInstance)
	}
	gen = fmt.Sprintf("#{==:#{pid}:#{start_time},%s}", expectedInstance)
	return gen, fmt.Sprintf("#{==:#{session_id},%s}", sessionID), nil
}

// modeGuard is what the guarded send and CheckPaneReady share: the condition (generation, session, not in a mode) and the
// report the declined branch prints.
func modeGuard(sessionID, expectedInstance, paneID string) (cond, report string, err error) {
	gen, sess, err := paneGuard(sessionID, expectedInstance, paneID)
	if err != nil {
		return "", "", err
	}
	cond = fmt.Sprintf("#{&&:%s,#{&&:#{==:#{pane_in_mode},0},%s}}", gen, sess)
	report = fmt.Sprintf("display-message -p -t '%s' '%s gen=%s mode=#{pane_in_mode} sess=#{session_id}'", paneID, modeRefusedSentinel, gen)
	return cond, report, nil
}

// runModeGuard runs the if-shell of modeGuardArgs: `then` only if the guard holds, all decided by the one server
// connection, and maps a declined guard to ErrGenerationMismatch / ErrPaneMismatch / ErrPaneBusy (in that order).
func runModeGuard(cmd *observedCmd, sessionID string) error {
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("tmux if-shell pane guard: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	s := strings.TrimSpace(string(out))
	if !strings.HasPrefix(s, modeRefusedSentinel) {
		return nil
	}
	switch {
	case strings.Contains(s, " gen=0 "):
		return ErrGenerationMismatch
	case !strings.HasSuffix(s, " sess="+sessionID):
		return ErrPaneMismatch
	default:
		return ErrPaneBusy
	}
}

// SendKeysIfInstanceAndMode sends keys to one explicit pane only if the server generation equals expectedInstance, the pane
// is in sessionID and `#{pane_in_mode}` is 0. nil: sent. A declined condition is ErrGenerationMismatch / ErrPaneMismatch /
// ErrPaneBusy; any other error means the invocation could not be completed (nothing was sent). The keys travel as hex like
// conditionalSendArgs.
func (r *RealExecutor) SendKeysIfInstanceAndMode(sessionID, expectedInstance, paneID string, keys ...string) error {
	cond, report, err := modeGuard(sessionID, expectedInstance, paneID)
	if err != nil {
		return err
	}
	var send strings.Builder
	fmt.Fprintf(&send, "send-keys -t '%s' -H", paneID)
	for _, k := range keys {
		for i := 0; i < len(k); i++ {
			fmt.Fprintf(&send, " %02x", k[i])
		}
	}
	return runModeGuard(tmuxCmd(modeGuardArgs(paneID, cond, send.String(), report)...), sessionID)
}

// CheckPaneReady is the guard of SendKeysIfInstanceAndMode with nothing sent. It only reads, so it ends with ctx; the send
// takes no deadline on purpose (a timed-out send is an unknown outcome).
func (r *RealExecutor) CheckPaneReady(ctx context.Context, sessionID, expectedInstance, paneID string) error {
	cond, report, err := modeGuard(sessionID, expectedInstance, paneID)
	if err != nil {
		return err
	}
	return runModeGuard(boundedRead(ctx, "tmux.read.CheckPaneReady", modeGuardArgs(paneID, cond, "display-message -p ''", report)...), sessionID)
}

// CancelPaneMode leaves copy / view mode of one pane, only on the expected server and session (one if-shell). Any other
// mode (a chooser) stays. A declined condition is not an error: CheckPaneReady says what is there. It ends with ctx: doing
// it again is harmless, so a timed-out cancel costs nothing.
func (r *RealExecutor) CancelPaneMode(ctx context.Context, sessionID, expectedInstance, paneID string) error {
	gen, sess, err := paneGuard(sessionID, expectedInstance, paneID)
	if err != nil {
		return err
	}
	cond := fmt.Sprintf("#{&&:%s,#{&&:%s,#{||:#{==:#{pane_mode},copy-mode},#{==:#{pane_mode},view-mode}}}}", gen, sess)
	cmd := boundedRead(ctx, "tmux.read.CancelPaneMode", "if-shell", "-F", "-t", paneID, cond, fmt.Sprintf("send-keys -t '%s' -X cancel", paneID))
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if _, err := cmd.Output(); err != nil {
		return fmt.Errorf("tmux cancel pane mode: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
