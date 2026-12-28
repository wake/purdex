package control

import (
	"bytes"
	"context"
	"os"
	"strings"

	"github.com/wake/purdex/internal/execstat"
)

// dedicatedSession is the session the control client lives in; the daemon creates it, never borrows a user's.
const dedicatedSession = "pdx-control"

// DedicatedSession is the name of the session the control connection attaches to.
func DedicatedSession() string { return dedicatedSession }

// The session runs no shell (argv form: no rc files) and sleeps forever; closing it makes the daemon recreate it.
const dedicatedNote = "Purdex keeps its tmux control connection here; if you close this session the daemon recreates it. Switch away with Ctrl-b s (tmux choose-tree)."

// noServerStderr is a copy of internal/tmux.IsNoServer's text rules (this package cannot import it).
// shortcut: an unrecognised localised ENOENT is treated as an unknown error (no session is created, retried on the usual backoff), same outcome; only the log class differs.
func noServerStderr(s string) bool {
	if strings.Contains(s, "no server running") {
		return true
	}
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimRight(l, "\r")
		if strings.HasPrefix(l, "error connecting to ") && strings.HasSuffix(l, "(No such file or directory)") {
			return true
		}
	}
	return false
}

// ensureDedicated makes sure pdx-control exists. false = do not attach (no server, or an unexpected failure).
func (c *Conn) ensureDedicated(ctx context.Context) bool {
	has, ok := c.tmuxRun(ctx, "has-session", "-t", "="+dedicatedSession)
	if ok {
		return true
	}
	if noServerStderr(has) || !(strings.Contains(has, "can't find session") || strings.Contains(has, "no current target")) { // the latter: a live server with zero sessions
		return false
	}
	home, _ := os.UserHomeDir()
	out, ok := c.tmuxRun(ctx, "new-session", "-d", "-s", dedicatedSession, "-c", home, "--",
		"/bin/sh", "-c", "printf '%s\\n' '"+dedicatedNote+"'; exec sleep 2147483647",
		";", "set-option", "-t", "="+dedicatedSession+":", "detach-on-destroy", "on")
	return ok || strings.Contains(out, "duplicate session")
}

func (c *Conn) tmuxRun(ctx context.Context, args ...string) (stderr string, ok bool) {
	cmd := execstat.CommandContext(ctx, "tmux.control", c.opts.Bin, c.tmuxArgs(args...)...)
	cmd.Env = cleanEnv()
	var eb bytes.Buffer
	cmd.Stderr = &eb
	err := cmd.Run()
	return eb.String(), err == nil
}
