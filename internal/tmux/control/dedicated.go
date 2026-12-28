package control

import (
	"bytes"
	"context"
	"log"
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

// ownerOption marks the session the daemon created; a pdx-control without it is somebody else's and is never touched.
const (
	ownerOption = "@pdx-owner"
	ownerValue  = "purdex"
)

// OwnerFlagFormat is a tmux format that prints 1 when the session carries the owner marker, else 0. List readers ask for it so the
// App can hide the control session. `#{@...}` also resolves a same-named pane or window option, so the flag is only a display hint
// (together with the name check): the daemon never attaches, sets options or closes sessions because of it; attach decisions use show-options.
const OwnerFlagFormat = "#{==:#{" + ownerOption + "}," + ownerValue + "}"

type dedState int

const (
	dedDown  dedState = iota // no server or an unexpected failure: do not attach
	dedOK                    // ours and verified: attach
	dedTaken                 // a pdx-control without our marker exists: do not attach, do not touch
)

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

func nameTaken() {
	log.Printf("tmux control: session %q has no Purdex owner marker (a session of that name not made by Purdex, or the marker was not set when it was made); not attaching. Close that session and the next reconnect recreates it", dedicatedSession)
	execstat.Event("tmux.control.name_taken")
}

func ensureFail(stage, stderr string, err error) dedState {
	log.Printf("tmux control: ensure %s failed: %v: %q", stage, err, firstLine(stderr))
	return dedDown
}

// ensureDedicated makes sure pdx-control exists and is ours (carries the owner marker) before anyone attaches.
func (c *Conn) ensureDedicated(ctx context.Context) dedState {
	target := "=" + dedicatedSession + ":"
	_, has, err := c.tmuxRun(ctx, "has-session", "-t", "="+dedicatedSession)
	if err != nil {
		if noServerStderr(has) {
			return dedDown
		}
		if !(strings.Contains(has, "can't find session") || strings.Contains(has, "no current target")) { // the latter: a live server with zero sessions
			return ensureFail("has-session", has, err)
		}
		home, _ := os.UserHomeDir()
		_, out, err := c.tmuxRun(ctx, "new-session", "-d", "-s", dedicatedSession, "-c", home, "--",
			"/bin/sh", "-c", "printf '%s\\n' '"+dedicatedNote+"'; exec sleep 2147483647",
			";", "set-option", "-t", target, ownerOption, ownerValue,
			";", "set-option", "-t", target, "detach-on-destroy", "on")
		if err != nil && !strings.Contains(out, "duplicate session") {
			return ensureFail("new-session", out, err)
		}
	}
	val, se, err := c.tmuxRun(ctx, "show-options", "-t", target, "-v", "-q", ownerOption)
	if err != nil {
		return ensureFail("read-owner", se, err)
	}
	if strings.TrimSpace(val) != ownerValue {
		nameTaken()
		return dedTaken
	}
	if _, se, err := c.tmuxRun(ctx, "set-option", "-t", target, "detach-on-destroy", "on"); err != nil {
		return ensureFail("set-detach-on-destroy", se, err)
	}
	return dedOK
}

func (c *Conn) tmuxRun(ctx context.Context, args ...string) (stdout, stderr string, err error) {
	cmd := execstat.CommandContext(ctx, "tmux.control", c.opts.Bin, c.tmuxArgs(args...)...)
	cmd.Env = cleanEnv()
	var ob, eb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &ob, &eb
	err = cmd.Run()
	return ob.String(), eb.String(), err
}
