package tmux

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/tmux/control"
)

// controlRig is a private tmux server (TMUX_TMPDIR, as executor_read_test.go does) with one session called 工作, and a Ready control
// connection to it: Conn's Socket is empty, so it reaches the same default socket the forks do.
type controlRig struct {
	conn   *control.Conn
	cancel context.CancelFunc
	plain  *RealExecutor
	ctl    *RealExecutor
}

func newControlRig(t *testing.T) *controlRig {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not installed")
	}
	dir, err := os.MkdirTemp("/tmp", "pdxcr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	t.Setenv("TMUX_TMPDIR", dir)
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")
	t.Cleanup(func() { _ = exec.Command("tmux", "kill-server").Run() })
	if out, err := exec.Command("tmux", "-f", "/dev/null", "new-session", "-d", "-s", "工作", "-x", "80", "-y", "24", "/bin/sh").CombinedOutput(); err != nil {
		t.Skipf("cannot start a tmux session: %v %s", err, out)
	}
	conn := control.New(control.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	conn.Start(ctx)
	t.Cleanup(cancel)
	for end := time.Now().Add(5 * time.Second); conn.State() != control.Ready; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the control connection never became Ready")
		}
	}
	return &controlRig{conn: conn, cancel: cancel, plain: NewRealExecutor(), ctl: NewRealExecutor(WithControl(conn))}
}

func tagTotal(name string) int64 {
	for _, s := range execstat.Tags() {
		if s.Name == name {
			return s.Total
		}
	}
	return 0
}

func eventTotal(name string) int64 {
	for _, s := range execstat.Events() {
		if s.Name == name {
			return s.Total
		}
	}
	return 0
}

func TestControlAccessor(t *testing.T) {
	if NewRealExecutor().Control() != nil {
		t.Fatal("an executor without WithControl must report no connection")
	}
	c := control.New(control.Options{})
	if NewRealExecutor(WithControl(c)).Control() != c {
		t.Fatal("Control must return the connection given to WithControl")
	}
}

func TestReadSeamSameBytes(t *testing.T) {
	rig := newControlRig(t)
	ctx := context.Background()
	for _, args := range [][]string{
		{"list-sessions", "-F", "#{session_id}\t#{session_name}"},
		{"display-message", "-p", "-t", "=工作:", "#{session_name}"},
	} {
		want, err := rig.plain.read(ctx, "tmux.read.Test", args...)
		if err != nil {
			t.Fatal(err)
		}
		got, err := rig.ctl.read(ctx, "tmux.read.Test", args...)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("%v: control %q, fork %q", args, got, want)
		}
	}
}

func TestReadSeamCommandErrorDoesNotFork(t *testing.T) {
	rig := newControlRig(t)
	before, ctlBefore := tagTotal("tmux.read"), eventTotal("tmux.ctl.read.Seam")
	_, err := rig.ctl.read(context.Background(), "tmux.read.Seam", "has-session", "-t", "=nosuch")
	var ce *control.CommandError
	if !errors.As(err, &ce) {
		t.Fatalf("err = %v, want a *control.CommandError", err)
	}
	if got := tagTotal("tmux.read"); got != before {
		t.Fatalf("tmux.read forks %d -> %d: a CommandError must not fork", before, got)
	}
	if got := eventTotal("tmux.ctl.read.Seam"); got != ctlBefore+1 {
		t.Fatalf("tmux.ctl.read.Seam %d -> %d, want +1", ctlBefore, got)
	}
}

func TestReadSeamFallsBackWhenClosed(t *testing.T) {
	rig := newControlRig(t)
	rig.cancel()
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) { // the connection notices the end of its ctx a moment later
		if _, err := rig.conn.Run(context.Background(), "list-sessions"); errors.Is(err, control.ErrClosed) {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the connection never reported itself closed")
		}
	}
	before, fb := tagTotal("tmux.read"), eventTotal("tmux.ctl.fallback")
	out, err := rig.ctl.read(context.Background(), "tmux.read.Seam", "list-sessions", "-F", "#{session_name}")
	if err != nil || string(out) != "工作\n" {
		t.Fatalf("out %q err %v", out, err)
	}
	if got := tagTotal("tmux.read"); got != before+1 {
		t.Fatalf("tmux.read forks %d -> %d, want +1", before, got)
	}
	if got := eventTotal("tmux.ctl.fallback"); got != fb+1 {
		t.Fatalf("tmux.ctl.fallback %d -> %d, want +1", fb, got)
	}
}

func TestTmuxStderr(t *testing.T) {
	ee := &exec.ExitError{Stderr: []byte("no server running on /x")}
	for name, tc := range map[string]struct {
		err  error
		want string
		ok   bool
	}{
		"exit":     {ee, "no server running on /x", true},
		"command":  {&control.CommandError{Msg: "can't find session: x"}, "can't find session: x", true},
		"wrapped":  {errors.Join(errors.New("ctx"), &control.CommandError{Msg: "m"}), "m", true},
		"other":    {errors.New("boom"), "", false},
		"closed":   {control.ErrClosed, "", false},
		"strconv.": {strconv.ErrRange, "", false},
	} {
		got, ok := tmuxStderr(tc.err)
		if got != tc.want || ok != tc.ok {
			t.Errorf("%s: (%q, %v), want (%q, %v)", name, got, ok, tc.want, tc.ok)
		}
	}
	if !IsNoServer(func() string { s, _ := tmuxStderr(ee); return s }()) {
		t.Error("an ExitError's stderr must reach IsNoServer")
	}
}
