// internal/tmux/kill_session_conditional.go — kill a session only if the tmux
// server is still the one the caller means.
//
// The companion of send_keys_conditional.go, for the same reason. A daemon
// that created a session under one generation and wants it gone again cannot
// `kill-session -t <name>`: the server may have restarted in between, the
// session it made died with the old server, and the name may now belong to a
// stranger on the new one. Nor can it check the generation first and kill
// second — two invocations are two connections, and a restart fits between
// them. `if-shell -F` evaluates the comparison and runs the kill in the one
// server that received the invocation, targeting the session by id (`$N`),
// which unlike a name cannot be re-pointed.
package tmux

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/wake/purdex/internal/execstat"
)

// ConditionalKills is the part of Executor that kills a session only while the server says it is still the one meant.
type ConditionalKills interface {
	// KillSessionIfInstance kills the session id only when the tmux server's
	// generation equals expectedInstance, evaluated by the SAME server
	// connection that performs the kill — so a session created under one
	// generation is never "killed" by name on the server that replaced it.
	// See kill_session_conditional.go.
	//
	// (true, nil) killed; (false, nil) the server declined; (false, err) the
	// invocation could not be completed and nothing was killed (err wraps
	// ErrNoSession when the id is gone on the matching server).
	KillSessionIfInstance(sessionID, expectedInstance string) (killed bool, err error)
	// KillSessionIfTagged is KillSessionIfInstance that also requires the session's user option to still equal value (a spawn op
	// id), judged by the same server in the same invocation. See kill_session_conditional.go.
	KillSessionIfTagged(sessionID, expectedInstance, option, value string) (killed bool, err error)
	// KillSessionIfInstanceBounded is KillSessionIfInstance with a deadline (#4526). A timeout (err wraps
	// context.DeadlineExceeded, never ErrNoSession) is an UNKNOWN outcome, not "not sent": tmux may still read the command and
	// kill the session later. Use it only where all of this holds: the session is to end whatever happens; the caller just logs,
	// or answers "retry" and takes a session that is gone by then as done; and returning early gives nobody a chance to decide
	// something else about the session that they did not have while the kill was waited for. Where a person or a lead acts on
	// the answer (closing a member, a hand-off), use the plain one.
	KillSessionIfInstanceBounded(sessionID, expectedInstance string) (killed bool, err error)
	// KillSessionIfTaggedBounded is KillSessionIfTagged with that deadline, for the same callers only.
	KillSessionIfTaggedBounded(sessionID, expectedInstance, option, value string) (killed bool, err error)
}

// conditionalKillArgs builds the single tmux invocation: the condition,
// `kill-session -t '$N'`, and the refusal branch that prints the sentinel.
func conditionalKillArgs(sessionID, expectedInstance string) ([]string, error) {
	if !sessionIDPattern.MatchString(sessionID) {
		return nil, fmt.Errorf("tmux kill-session: %q is not a session id", sessionID)
	}
	if !instancePattern.MatchString(expectedInstance) {
		return nil, fmt.Errorf("%w: %q", ErrUnsafeInstance, expectedInstance)
	}
	condition := fmt.Sprintf("#{==:#{pid}:#{start_time},%s}", expectedInstance)
	return []string{
		"if-shell", "-F", condition,
		// Single quotes: tmux expands `$name` inside double quotes, and a
		// session id starts with `$`. Session ids contain no quote.
		fmt.Sprintf("kill-session -t '%s'", sessionID),
		"display-message -p " + generationRefusedSentinel,
	}, nil
}

// spawnOpValuePattern is what a tag value may be where it is put into a tmux format: a spawn op id, a lower-case UUID. A format
// is parsed by tmux — a `}`, `,`, `#` or quote in a value could rewrite the condition — so the value is not escaped but
// refused unless it is of this one shape, which has none of them.
var spawnOpValuePattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// conditionalKillTaggedArgs is conditionalKillArgs with the session's user option in the same condition: the kill happens only
// if the server is still the expected generation AND the session still carries option=value. `-t '$N:'` is what lets the format
// read THAT session's option (without a target it would read whatever session the server calls current).
func conditionalKillTaggedArgs(sessionID, expectedInstance, option, value string) ([]string, error) {
	if !sessionIDPattern.MatchString(sessionID) {
		return nil, fmt.Errorf("tmux kill-session: %q is not a session id", sessionID)
	}
	if !instancePattern.MatchString(expectedInstance) {
		return nil, fmt.Errorf("%w: %q", ErrUnsafeInstance, expectedInstance)
	}
	if !userOptionPattern.MatchString(option) {
		return nil, fmt.Errorf("tmux kill-session: %q is not a user option name", option)
	}
	if !spawnOpValuePattern.MatchString(value) {
		return nil, fmt.Errorf("tmux kill-session: %q is not a spawn op id", value)
	}
	condition := fmt.Sprintf("#{&&:#{==:#{pid}:#{start_time},%s},#{==:#{%s},%s}}", expectedInstance, option, value)
	return []string{
		"if-shell", "-F", "-t", sessionID + ":", condition,
		fmt.Sprintf("kill-session -t '%s'", sessionID),
		"display-message -p " + generationRefusedSentinel,
	}, nil
}

// KillSessionIfTagged kills the session with the given id only if the tmux server is still the expected generation AND the
// session still carries the user option set to value, the comparison and the kill being ONE tmux invocation. It is for a
// caller that decided to kill from a read of the owner (the boot sweep of orphan spawn sessions): between that read and a plain
// KillSessionIfInstance the owner could change — the user clears the tag, taking the session over — and the kill would still
// land. Here the server evaluates the tag where it kills.
//
// Returns as KillSessionIfInstance does: (true, nil) killed; (false, nil) the server declined (another generation, the tag is
// not value any more, or the session is gone — the kill names its target by id, so it can land on that session alone);
// (false, err) nothing was killed — a value that is not a spawn op id (a lower-case UUID) or a name that is not a user option
// is refused before tmux runs.
func (r *RealExecutor) KillSessionIfTagged(sessionID, expectedInstance, option, value string) (bool, error) {
	args, err := conditionalKillTaggedArgs(sessionID, expectedInstance, option, value)
	if err != nil {
		return false, err
	}
	return r.runConditionalKill(sessionID, args)
}

// KillSessionIfInstance kills the session with the given id only if the tmux
// server's generation equals expectedInstance, with the comparison and the
// kill performed by one server connection.
//
// Returns (true, nil) when the session was killed, (false, nil) when the
// server evaluated the condition and declined — the generation has moved, the
// session this caller means no longer exists, and whatever now answers to
// its id or name is somebody else's — and (false, err) when the invocation
// could not be completed: no server, or the id is gone on the matching server
// (err wraps ErrNoSession). The caller must treat the last as "unknown,
// nothing killed", not as a refusal.
func (r *RealExecutor) KillSessionIfInstance(sessionID, expectedInstance string) (bool, error) {
	args, err := conditionalKillArgs(sessionID, expectedInstance)
	if err != nil {
		return false, err
	}
	return r.runConditionalKill(sessionID, args)
}

// KillSessionIfInstanceBounded is KillSessionIfInstance with a deadline; see ConditionalKills for who may use it.
func (r *RealExecutor) KillSessionIfInstanceBounded(sessionID, expectedInstance string) (bool, error) {
	args, err := conditionalKillArgs(sessionID, expectedInstance)
	if err != nil {
		return false, err
	}
	return r.runBoundedKill(sessionID, args)
}

// KillSessionIfTaggedBounded is KillSessionIfTagged with a deadline; see ConditionalKills for who may use it.
func (r *RealExecutor) KillSessionIfTaggedBounded(sessionID, expectedInstance, option, value string) (bool, error) {
	args, err := conditionalKillTaggedArgs(sessionID, expectedInstance, option, value)
	if err != nil {
		return false, err
	}
	return r.runBoundedKill(sessionID, args)
}

// killContext is the deadline of a bounded kill. A var so a test can shorten it.
var killContext = readTimeout

// runBoundedKill is runConditionalKill whose tmux client is ended at the deadline. A late kill can only end the session that was
// meant: the server judges the condition when it runs, and never reuses an id while it lives.
func (r *RealExecutor) runBoundedKill(sessionID string, args []string) (bool, error) {
	ctx, cancel := killContext()
	defer cancel()
	// Counted under "tmux.cmd" as every kill is, not among the reads.
	cmd := &observedCmd{Cmd: execstat.CommandContext(ctx, "tmux.cmd", "tmux", args...), counter: &execstat.Tmux}
	cmd.WaitDelay = readWaitDelay
	killed, err := r.runKill(sessionID, cmd)
	if err != nil && !errors.Is(err, ErrNoSession) { // tmux's own "gone" stands, however late
		if cerr := readCtxErr(ctx, "tmux if-shell kill-session "+sessionID, err); cerr != nil {
			return false, cerr
		}
	}
	return killed, err
}

// runConditionalKill runs the one invocation, for as long as tmux takes.
func (r *RealExecutor) runConditionalKill(sessionID string, args []string) (bool, error) {
	return r.runKill(sessionID, tmuxCmd(args...))
}

// runKill runs a conditional kill and reads its answer: the refusal sentinel is a decline, a missing session is
// ErrNoSession, any other failure an error; nothing was killed in either of the last two.
func (r *RealExecutor) runKill(sessionID string, cmd *observedCmd) (bool, error) {
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if strings.Contains(msg, "can't find session") {
			return false, fmt.Errorf("tmux if-shell kill-session %s: %w: %s", sessionID, ErrNoSession, msg)
		}
		return false, fmt.Errorf("tmux if-shell kill-session %s: %w: %s", sessionID, err, msg)
	}
	if strings.Contains(string(out), generationRefusedSentinel) {
		return false, nil
	}
	return true, nil
}
