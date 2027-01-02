package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/gitenv"
)

const (
	maxOutput    = 8 << 20
	maxStderrLog = 500
	tagRemote    = "remote" // the one git that reads origin's address
)

var (
	errTimeout     = errors.New("git: timeout")
	errNoGit       = errors.New("git: not installed")
	errOutputLimit = errors.New("git: output over the limit")
	errNotRepo     = errors.New("git: not a repository")
)

// gitError is a git that ran and failed; stderr is never kept on it (it only goes to the log).
type gitError struct{ exit int }

func (e *gitError) Error() string { return "git: exit " + strconv.Itoa(e.exit) }

// runner starts every git of this module; git is the executable (empty: "git on PATH"), a field for tests.
type runner struct{ git string }

// capWriter keeps the first max bytes and calls over once when more arrives; it never fails, so the child is only stopped by over.
type capWriter struct {
	buf  bytes.Buffer
	max  int
	hit  bool
	over func()
}

func (w *capWriter) Write(p []byte) (int, error) {
	if room := w.max - w.buf.Len(); len(p) > room {
		w.buf.Write(p[:max(room, 0)])
		if !w.hit {
			w.hit = true
			w.over()
		}
		return len(p), nil
	}
	return w.buf.Write(p)
}

// errNoExe: the executable is not there (not on PATH, or an absolute path that does not exist).
var errNoExe = errors.New("exec: not found")

// execCapped is the one place that starts a child of this module: counted by execstat under tag, output capped at maxOutput
// (errOutputLimit, with what was read before the stop), stderr kept in memory only (first maxStderrLog bytes). A process that ran and
// failed comes back as its *exec.ExitError, with stderr.
func execCapped(ctx context.Context, tag, exe, dir string, env, args []string) (out, stderr []byte, err error) {
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := execstat.CommandContext(cctx, tag, exe, args...)
	cmd.Dir, cmd.Env = dir, env
	o := &capWriter{max: maxOutput, over: cancel}
	var e capWriter
	e.max, e.over = maxStderrLog, func() {}
	cmd.Stdout, cmd.Stderr = o, &e
	cmd.WaitDelay = 2 * time.Second // a filter's grandchild may hold the pipes after git is gone
	err = cmd.Run()
	switch {
	case ctx.Err() != nil:
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, errTimeout
		}
		return nil, nil, ctx.Err()
	case o.hit:
		return o.buf.Bytes(), e.buf.Bytes(), errOutputLimit
	case errors.Is(err, exec.ErrNotFound), errors.Is(err, os.ErrNotExist): // the second: an absolute path that is not there
		return nil, nil, errNoExe
	}
	return o.buf.Bytes(), e.buf.Bytes(), err
}

// run is the one place that starts git: the fixed arguments and environment of spec 3.5, counted by execstat under "git.<tag>".
// extraEnv (the repo's filter overrides) goes last. With errOutputLimit the output is what was read before the stop.
func (r runner) run(ctx context.Context, tag, dir string, extraEnv []string, args ...string) ([]byte, error) {
	exe := r.git
	if exe == "" {
		exe = "git"
	}
	env := append(gitenv.Clean(os.Environ()), "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "LC_ALL=C")
	env = append(env, extraEnv...)
	out, stderr, err := execCapped(ctx, "git."+tag, exe, dir, env, append([]string{"--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"}, args...))
	var ee *exec.ExitError
	switch {
	case errors.Is(err, errNoExe):
		return nil, errNoGit
	case errors.As(err, &ee):
		if s := strings.TrimSpace(string(stderr)); tag == tagRemote {
			log.Printf("[git] %s: exit %d", tag, ee.ExitCode()) // what it said may hold origin's address (transfer.credentialsInUrl=die)
		} else if s != "" {
			log.Printf("[git] %s: exit %d: %s", tag, ee.ExitCode(), s)
		}
		return nil, &gitError{exit: ee.ExitCode()}
	case err == errTimeout, err == errOutputLimit, errors.Is(err, context.Canceled):
		return out, err
	case err != nil:
		return nil, fmt.Errorf("git: %w", err)
	}
	return out, nil
}

// localFilterEnv blanks every filter the repo itself defines (scope local or worktree): git diff and status run a filter's clean
// command. A filter of the user's global or system configuration is left alone (LFS), see spec 3.5.
func (r runner) localFilterEnv(ctx context.Context, dir string) ([]string, error) {
	out, err := r.run(ctx, "config", dir, nil, "config", "--show-scope", "-z", "--get-regexp", `^filter\.`)
	var ge *gitError
	if errors.As(err, &ge) && ge.exit == 1 { // no filter at all
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var env []string
	seen := map[string]bool{}
	set := func(k, v string) {
		n := strconv.Itoa(len(env) / 2)
		env = append(env, "GIT_CONFIG_KEY_"+n+"="+k, "GIT_CONFIG_VALUE_"+n+"="+v)
	}
	fields := strings.Split(string(out), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		scope, key := fields[i], fields[i+1]
		key, _, _ = strings.Cut(key, "\n")
		first, last := strings.Index(key, "."), strings.LastIndex(key, ".")
		if (scope != "local" && scope != "worktree") || first == last {
			continue
		}
		if name := key[first+1 : last]; !seen[name] {
			seen[name] = true
			for _, v := range []string{"clean", "smudge", "process"} {
				set("filter."+name+"."+v, "")
			}
			set("filter."+name+".required", "false")
		}
	}
	if len(env) == 0 {
		return nil, nil
	}
	return append(env, "GIT_CONFIG_COUNT="+strconv.Itoa(len(env)/2)), nil
}

// The arguments every diff / status adds to the fixed ones (spec 3.5): no external diff, no textconv, no relative paths.
var (
	diffFixed   = []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=dirty"}
	statusFixed = []string{"status", "--ignore-submodules=dirty"}
)
