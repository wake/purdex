package control

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

var sockSeq atomic.Int64

// newSock returns a private tmux -L label and kills that server on cleanup. It never touches the default server.
func newSock(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not found")
	}
	t.Setenv("TMUX", "")
	t.Setenv("TMUX_PANE", "") // the caller's own pane id (%0, %1…) would name a pane of the private server and decide where a bare attach lands
	sock := fmt.Sprintf("ctl-%d-%d", os.Getpid(), sockSeq.Add(1))
	t.Cleanup(func() { exec.Command("tmux", "-L", sock, "kill-server").Run() })
	return sock
}

func tmuxOut(t *testing.T, sock string, args ...string) string {
	t.Helper()
	out, err := exec.Command("tmux", append([]string{"-L", sock}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("tmux %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func newSession(t *testing.T, sock string, args ...string) {
	t.Helper()
	tmuxOut(t, sock, append([]string{"-f", "/dev/null", "new-session", "-d"}, args...)...)
}

func waitFor(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timeout after %v waiting for %s", d, what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func eventCount(name string) int64 {
	for _, s := range execstat.Events() {
		if s.Name == name {
			return s.Total
		}
	}
	return 0
}

func startConn(t *testing.T, sock string) (*Conn, context.CancelFunc) {
	t.Helper()
	c := New(Options{Socket: sock})
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	return c, cancel
}

func waitReady(t *testing.T, c *Conn, d time.Duration) {
	t.Helper()
	waitFor(t, d, "Ready", func() bool { return c.State() == Ready })
}

func TestConnReadyAndGeneration(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	want := tmuxOut(t, sock, "display-message", "-p", "#{pid}:#{start_time}")
	if got := c.Generation(); got != want {
		t.Fatalf("Generation = %q, want %q", got, want)
	}
}

func TestConnKillServerThenKick(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	tmuxOut(t, sock, "kill-server")
	waitFor(t, time.Second, "Down", func() bool { return c.State() == Down })
	if g := c.Generation(); g != "" {
		t.Fatalf("Generation while down = %q", g)
	}
	newSession(t, sock)
	c.Kick()
	waitReady(t, c, 2*time.Second)
}

func TestConnDetachReconnects(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	before := eventCount("tmux.control.reconnect")
	tmuxOut(t, sock, "detach-client", "-s", "pdx-control")
	waitFor(t, 3*time.Second, "reconnect", func() bool {
		return eventCount("tmux.control.reconnect") > before && c.State() == Ready
	})
	if _, err := c.Run(context.Background(), "display-message", "-p", "ok"); err != nil {
		t.Fatalf("Run after reconnect: %v", err)
	}
}

// Guard 1 alone: the session the Conn creates carries its own session-level detach-on-destroy on.
// tmux 3.7 refuses send-keys while the server's most recently active client is read-only. On a host where nobody has a terminal
// open that client is this connection, and every key the daemon sent failed with "client is read-only" (#4514).
func TestConnDoesNotStopOtherClientsSendingKeys(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a", "cat")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	if got := tmuxOut(t, sock, "list-clients", "-F", "#{client_readonly}"); got != "0" {
		t.Fatalf("the control client's client_readonly = %q, want 0", got)
	}
	tmuxOut(t, sock, "send-keys", "-t", "=a:", "-l", "x")
}

func TestConnDedicatedSessionHasOwnDetachOnDestroy(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a")
	tmuxOut(t, sock, "set", "-g", "detach-on-destroy", "off")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:", "-v", "detach-on-destroy"); got != "on" {
		t.Fatalf("session-level detach-on-destroy = %q, want on", got)
	}
}

// Guard 2 alone: pdx-control made elsewhere (no session-level option) under a global detach-on-destroy off. tmux then
// moves the control client to a/b when pdx-control dies; the %session-changed check must drop it and reconnect.
func TestConnSessionChangedGuardAlone(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a", "tail", "-f", "/dev/null")
	newSession(t, sock, "-s", "b", "tail", "-f", "/dev/null")
	newSession(t, sock, "-s", "pdx-control", "sh", "-c", "exec sleep 600")
	tmuxOut(t, sock, "set-option", "-t", "=pdx-control:", ownerOption, ownerValue) // marked, but no session-level detach-on-destroy
	tmuxOut(t, sock, "set", "-g", "detach-on-destroy", "off")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	ctl := func() string {
		for _, l := range strings.Split(tmuxOut(t, sock, "list-clients", "-F", "#{client_control_mode} #{client_session}"), "\n") {
			if s, ok := strings.CutPrefix(l, "1 "); ok {
				return s
			}
		}
		return ""
	}
	old := tmuxOut(t, sock, "display-message", "-p", "-t", "=pdx-control:", "#{session_id}")
	tmuxOut(t, sock, "kill-session", "-t", "=pdx-control")
	end := time.Now().Add(2 * time.Second)
	for {
		if s := ctl(); s == "a" || s == "b" {
			t.Fatalf("control client stayed on %q", s)
		}
		if c.State() == Ready && ctl() == "pdx-control" &&
			tmuxOut(t, sock, "display-message", "-p", "-t", "=pdx-control:", "#{session_id}") != old {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("not Ready on a new pdx-control within 2s (state %v, on %q)", c.State(), ctl())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// D-5: with the user's global detach-on-destroy off, killing pdx-control must not move the control client onto
// a or b; it reconnects and is Ready again on a freshly created pdx-control within 2s.
func TestConnDedicatedSessionKilledRecreates(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a")
	newSession(t, sock, "-s", "b")
	tmuxOut(t, sock, "set", "-g", "detach-on-destroy", "off")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	ctlSession := func() string {
		for _, l := range strings.Split(tmuxOut(t, sock, "list-clients", "-F", "#{client_control_mode} #{client_session}"), "\n") {
			if s, ok := strings.CutPrefix(l, "1 "); ok {
				return s
			}
		}
		return ""
	}
	if got := ctlSession(); got != "pdx-control" {
		t.Fatalf("control client on %q, want pdx-control", got)
	}
	oldID := tmuxOut(t, sock, "display-message", "-p", "-t", "=pdx-control:", "#{session_id}")
	tmuxOut(t, sock, "kill-session", "-t", "=pdx-control")
	end := time.Now().Add(2 * time.Second)
	for {
		if s := ctlSession(); s == "a" || s == "b" {
			t.Fatalf("control client moved onto %q", s)
		}
		if c.State() == Ready && ctlSession() == "pdx-control" &&
			tmuxOut(t, sock, "display-message", "-p", "-t", "=pdx-control:", "#{session_id}") != oldID {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("not Ready on a new pdx-control within 2s (state %v, on %q)", c.State(), ctlSession())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Renaming pdx-control is a known limitation: record what tmux and the Conn actually do.
func TestConnRenamedDedicatedSessionBehaviour(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	tmuxOut(t, sock, "rename-session", "-t", "=pdx-control", "old-control")
	time.Sleep(1500 * time.Millisecond)
	t.Logf("after rename: state=%v sessions=%q clients=%q", c.State(),
		tmuxOut(t, sock, "list-sessions", "-F", "#{session_name}"),
		tmuxOut(t, sock, "list-clients", "-F", "#{client_control_mode} #{client_session}"))
}

// the new session runs no shell and carries a session-level detach-on-destroy on
func TestConnCreatesDedicatedSession(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a")
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:", "detach-on-destroy"); got != "detach-on-destroy on" {
		t.Fatalf("session option = %q", got)
	}
	if got := tmuxOut(t, sock, "display-message", "-p", "-t", "=pdx-control:", "#{pane_current_command}"); got != "sleep" {
		t.Fatalf("pane command = %q", got)
	}
	if n := strings.Count(tmuxOut(t, sock, "list-sessions", "-F", "#{session_name}"), "pdx-control"); n != 1 {
		t.Fatalf("pdx-control sessions = %d", n)
	}
}

func TestConnDoesNotResizeWindow(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "w", "-x", "120", "-y", "40")
	size := func() string {
		return tmuxOut(t, sock, "display-message", "-p", "-t", "=w:", "#{window_width}x#{window_height}")
	}
	before := size()
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	if after := size(); after != before {
		t.Fatalf("window size %s -> %s", before, after)
	}
}

// Production has no -L, so $TMUX is what would redirect the child; A is the default socket under a private TMUX_TMPDIR.
func TestConnIgnoresTMUXEnv(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "pdxc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(tmp) })
	b := newSock(t)
	newSession(t, b)
	tmuxEnv := tmuxOut(t, b, "display-message", "-p", "#{socket_path},#{pid},0")
	t.Setenv("TMUX_TMPDIR", tmp)
	a := "default"
	t.Cleanup(func() { exec.Command("tmux", "-L", a, "kill-server").Run() })
	newSession(t, a)
	t.Setenv("TMUX", tmuxEnv)
	c, _ := startConn(t, "")
	waitReady(t, c, 2*time.Second)
	wantA := tmuxOut(t, a, "display-message", "-p", "#{pid}:#{start_time}")
	if g := c.Generation(); g != wantA {
		t.Fatalf("Generation = %q, want A = %q (B is %s)", g, wantA, tmuxEnv)
	}
}

func TestConnForgedPathReconnects(t *testing.T) {
	sock := newSock(t)
	dir := filepath.Join(t.TempDir(), "x\n%end 0 0 1\ny")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	newSession(t, sock, "-s", "forge", "-c", dir)
	waitFor(t, 2*time.Second, "pane cwd", func() bool {
		return strings.Contains(tmuxOut(t, sock, "display-message", "-p", "-t", "=forge:", "#{pane_current_path}"), "%end")
	})
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	before := eventCount("tmux.control.forged")
	_, err := c.Run(context.Background(), "display-message", "-p", "-t", "=forge:", "#{pane_current_path}")
	if !errors.Is(err, ErrClosed) {
		t.Fatalf("err = %v, want ErrClosed", err)
	}
	waitFor(t, time.Second, "forged event", func() bool { return eventCount("tmux.control.forged") == before+1 })
	waitReady(t, c, 3*time.Second)
}

// plainClient starts a plain `tmux attach` (no -t) on a pty and returns the session it landed on; stop kills it.
func plainClient(t *testing.T, sock, target string) (landed string, stop func()) {
	t.Helper()
	args := []string{"-q", "/dev/null", "tmux", "-L", sock, "attach"}
	if target != "" {
		args = append(args, "-t", target)
	}
	scr := exec.Command("script", args...)
	scr.Env = append(os.Environ(), "TERM=xterm-256color")
	in, err := scr.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := scr.Start(); err != nil {
		t.Skipf("script: %v", err)
	}
	plain := func() map[string]string { // client pid -> session, plain clients only
		m := map[string]string{}
		for _, l := range strings.Split(tmuxOut(t, sock, "list-clients", "-F", "#{client_control_mode} #{client_pid} #{client_session}"), "\n") {
			if f := strings.Fields(l); len(f) == 3 && f[0] == "0" {
				m[f[1]] = f[2]
			}
		}
		return m
	}
	before := plain()
	var pid string
	waitFor(t, 3*time.Second, "plain client", func() bool {
		for p, s := range plain() {
			if _, old := before[p]; !old {
				pid, landed = p, s
				return true
			}
		}
		return false
	})
	return landed, func() {
		in.Close()
		scr.Process.Kill()
		scr.Wait()
		waitFor(t, 3*time.Second, "plain client gone", func() bool { _, ok := plain()[pid]; return !ok })
	}
}

func plainAttachLands(t *testing.T, sock string) string {
	got, stop := plainClient(t, sock, "")
	stop()
	return got
}

// D-6 (tmux 3.6a, spec 2.3): where a bare `tmux attach` lands with and without the control client.
// Case 5 is a recorded limitation (control client attached last, every user session already has a client).
func TestConnPlainAttachLandsOnUserSession(t *testing.T) {
	type tc struct {
		name string
		run  func(t *testing.T, sock string) string
		want string
	}
	start := func(t *testing.T, sock string) *Conn {
		c, _ := startConn(t, sock)
		waitReady(t, c, 2*time.Second)
		return c
	}
	for _, c := range []tc{
		{"1 X and Y unattached, no control client (baseline)", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			newSession(t, sock, "-s", "Y", "tail", "-f", "/dev/null")
			return plainAttachLands(t, sock)
		}, "Y"},
		{"2 one unattached user session", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			start(t, sock)
			return plainAttachLands(t, sock)
		}, "X"},
		{"3 X and Y attached, pdx-control not most recent", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			newSession(t, sock, "-s", "Y", "tail", "-f", "/dev/null")
			start(t, sock)
			_, s1 := plainClient(t, sock, "=X")
			defer s1()
			_, s2 := plainClient(t, sock, "=Y")
			defer s2()
			return plainAttachLands(t, sock)
		}, "Y"},
		{"4 X and Y unattached, control attached last", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			newSession(t, sock, "-s", "Y", "tail", "-f", "/dev/null")
			start(t, sock)
			return plainAttachLands(t, sock)
		}, "Y"},
		{"5 X and Y attached, control attached last (recorded)", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			newSession(t, sock, "-s", "Y", "tail", "-f", "/dev/null")
			_, s1 := plainClient(t, sock, "=X")
			defer s1()
			_, s2 := plainClient(t, sock, "=Y")
			defer s2()
			start(t, sock)
			return plainAttachLands(t, sock)
		}, "pdx-control"},
		{"6 only pdx-control", func(t *testing.T, sock string) string {
			newSession(t, sock, "-s", "X", "tail", "-f", "/dev/null")
			c := start(t, sock)
			tmuxOut(t, sock, "kill-session", "-t", "=X")
			waitReady(t, c, 2*time.Second)
			return plainAttachLands(t, sock)
		}, "pdx-control"},
	} {
		t.Run(c.name, func(t *testing.T) {
			sock := newSock(t)
			if got := c.run(t, sock); got != c.want {
				t.Fatalf("landed on %q, want %q", got, c.want)
			}
		})
	}
}

func TestConnCtxEndStopsChild(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c, cancel := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	cancel()
	waitFor(t, time.Second, "no clients left", func() bool {
		return tmuxOut(t, sock, "list-clients", "-F", "#{client_session}") == ""
	})
	if _, err := c.Run(context.Background(), "display-message", "-p", "x"); !errors.Is(err, ErrClosed) {
		t.Fatalf("Run after ctx end = %v, want ErrClosed", err)
	}
}

func TestConnNoServerNoSession(t *testing.T) {
	sock := newSock(t)
	c, _ := startConn(t, sock)
	time.Sleep(300 * time.Millisecond)
	if c.State() != Down {
		t.Fatalf("state with no server = %v", c.State())
	}
	if _, err := c.Run(context.Background(), "display-message", "-p", "x"); !errors.Is(err, ErrNotReady) {
		t.Fatalf("Run = %v, want ErrNotReady", err)
	}
	// a server that keeps running with zero sessions: the Conn makes its own session (it never starts a server itself)
	tmuxOut(t, sock, "-f", "/dev/null", "start-server", ";", "set", "-s", "exit-empty", "off")
	c.Kick() // a live server with no session: pdx-control is created, no Kick needed after this
	waitReady(t, c, 2*time.Second)
	if got := tmuxOut(t, sock, "list-sessions", "-F", "#{session_name}"); got != "pdx-control" {
		t.Fatalf("sessions = %q", got)
	}
}

func TestConnWedgedConnectionIsReplaced(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c := New(Options{Socket: sock, Timeout: 300 * time.Millisecond})
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	waitReady(t, c, 2*time.Second)
	// control mode hands the client's stdio to the server, so it is the server that has to stall
	pid, err := strconv.Atoi(tmuxOut(t, sock, "display-message", "-p", "#{pid}"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Kill(pid, syscall.SIGCONT) }) // runs before newSock's kill-server
	before := eventCount("tmux.control.reconnect")
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil { // this test's private server
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	start := time.Now()
	rctx, rcancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer rcancel()
	_, err = c.Run(rctx, "display-message", "-p", "x")
	if !errors.Is(err, ErrClosed) || time.Since(start) > 3*time.Second {
		t.Fatalf("Run = %v after %v, want ErrClosed within 3s", err, time.Since(start))
	}
	syscall.Kill(pid, syscall.SIGCONT)
	waitFor(t, 3*time.Second, "replacement", func() bool {
		return eventCount("tmux.control.reconnect") > before && c.State() == Ready
	})
}

func TestConnStartOnlyOnce(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c, _ := startConn(t, sock)
	ctxB, cancelB := context.WithCancel(context.Background())
	t.Cleanup(cancelB)
	c.Start(ctxB) // ignored: only the first Start is effective
	waitReady(t, c, 2*time.Second)
	time.Sleep(300 * time.Millisecond) // let a stray second supervisor attach if it exists
	if n := len(strings.Fields(tmuxOut(t, sock, "list-clients", "-F", "#{client_pid}"))); n != 1 {
		t.Fatalf("control clients = %d, want 1", n)
	}
	cancelB()
	time.Sleep(300 * time.Millisecond)
	if st := c.State(); st != Ready {
		t.Fatalf("State after cancelling second ctx = %v, want Ready", st)
	}
	if _, err := c.Run(context.Background(), "display-message", "-p", "x"); err != nil {
		t.Fatalf("Run = %v", err)
	}
}

// No server: `tmux -V` is forked once per Conn, and attach attempts are spaced by idleWait (30s in production).
func TestConnNoServerProbesOnceAndBacksOff(t *testing.T) {
	sock := newSock(t)
	real, _ := exec.LookPath("tmux")
	logf := filepath.Join(t.TempDir(), "calls")
	wrap := filepath.Join(t.TempDir(), "tmux")
	script := "#!/bin/sh\necho \"$@\" >> " + logf + "\nexec " + real + " \"$@\"\n"
	if err := os.WriteFile(wrap, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c := New(Options{Bin: wrap, Socket: sock})
	c.idleWait = 250 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	time.Sleep(1300 * time.Millisecond)
	data, _ := os.ReadFile(logf)
	calls := strings.Split(strings.TrimSpace(string(data)), "\n")
	var vers, attaches, has int
	for _, l := range calls {
		switch {
		case strings.HasSuffix(l, " -V"):
			vers++
		case strings.Contains(l, " has-session "):
			has++
		case strings.Contains(l, " attach "), strings.Contains(l, "new-session"):
			attaches++
		}
	}
	// 1.3s / 250ms: at most 6 attempts if spaced by idleWait; at least 3 proves it kept retrying.
	if vers != 1 || attaches != 0 || has < 3 || has > 6 {
		t.Fatalf("tmux -V x%d, has-session x%d, attach/new-session x%d; calls:\n%s", vers, has, attaches, data)
	}
	newSession(t, sock)
	c.Kick()
	waitReady(t, c, 2*time.Second)
}

const topoFormat = `#{S:#{session_id}=#{session_attached}[#{W:#{window_id}(#{P:#{pane_id}})}]}`

// waitTopo reads until a "topo" subscription-changed reports wantPanes panes.
func waitTopo(t *testing.T, ch <-chan Notification, wantPanes int) {
	t.Helper()
	end := time.After(2 * time.Second)
	for {
		select {
		case n, ok := <-ch:
			if ok && n.Name == "subscription-changed" && len(n.Args) > 0 && n.Args[0] == "topo" && strings.Count(n.Value, "%") == wantPanes {
				return
			}
		case <-end:
			t.Fatalf("no topo change with %d panes within 2s", wantPanes)
		}
	}
}

func panes(t *testing.T, sock string) int {
	return len(strings.Fields(tmuxOut(t, sock, "list-panes", "-a", "-F", "#{pane_id}")))
}

func TestConnSubscriptionSurvivesReconnect(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "a")
	newSession(t, sock, "-s", "b")
	c := New(Options{Socket: sock})
	c.Subscribe("topo", topoFormat)
	ch, cancelN := c.Notifications()
	defer cancelN()
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	waitReady(t, c, 2*time.Second)
	tmuxOut(t, sock, "split-window", "-d", "-t", "a")
	waitTopo(t, ch, 4)

	tmuxOut(t, sock, "kill-server")
	waitFor(t, time.Second, "Down", func() bool { return c.State() == Down })
	newSession(t, sock, "-s", "a")
	c.Kick()
	waitReady(t, c, 2*time.Second)
	tmuxOut(t, sock, "split-window", "-d", "-t", "a")
	waitTopo(t, ch, 3)
}

func TestConnNotificationsReplayState(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c := New(Options{Socket: sock})
	if n := <-firstOf(c); n.Name != "down" {
		t.Fatalf("before start: %q, want down", n.Name)
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	waitReady(t, c, 2*time.Second)
	if n := <-firstOf(c); n.Name != "ready" {
		t.Fatalf("when ready: %q, want ready", n.Name)
	}
}

// firstOf returns the first notification a fresh subscriber sees, or "" after 1s.
func firstOf(c *Conn) <-chan Notification {
	ch, _ := c.Notifications()
	out := make(chan Notification, 1)
	go func() {
		select {
		case n := <-ch:
			out <- n
		case <-time.After(time.Second):
			out <- Notification{}
		}
	}()
	return out
}

func recv(t *testing.T, ch <-chan Notification) Notification {
	t.Helper()
	select {
	case n := <-ch:
		return n
	case <-time.After(2 * time.Second):
		t.Fatal("no notification within 2s")
		return Notification{}
	}
}

func TestNotificationFanOutIsolatesSlowSubscriber(t *testing.T) {
	c := New(Options{})
	slow, cancelSlow := c.Notifications()
	fast, cancelFast := c.Notifications()
	defer cancelFast()
	recv(t, fast) // initial "down"
	for i := 0; i < 100; i++ {
		c.emit(Notification{Name: "sessions-changed"})
		if n := recv(t, fast); n.Name != "sessions-changed" {
			t.Fatalf("fast subscriber got %q at %d", n.Name, i)
		}
	}
	for i := 0; i < 64; i++ { // the slow one drains what fit
		recv(t, slow)
	}
	c.emit(Notification{Name: "sessions-changed"})
	if n := recv(t, slow); n.Name != "ready" {
		t.Fatalf("after loss the slow subscriber got %q, want ready", n.Name)
	}
	cancelSlow()
	cancelSlow() // idempotent
	if _, ok := <-slow; ok {
		t.Fatal("channel still open after cancel")
	}
	c.emit(Notification{Name: "sessions-changed"}) // must not panic on the closed channel
}

// Cancelling Start's ctx while subscriptions are being sent must not wait out Timeout, nor wait on a stalled server.
func TestConnCancelDuringSubscribeSend(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	spid, err := strconv.Atoi(tmuxOut(t, sock, "display-message", "-p", "#{pid}"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Kill(spid, syscall.SIGCONT) }) // runs before newSock's kill-server
	c := New(Options{Socket: sock, Timeout: 10 * time.Second})
	c.Subscribe("a", "#{session_name}")
	reached := make(chan struct{})
	c.beforeSub = func() {
		syscall.Kill(spid, syscall.SIGSTOP) // this test's private server: the subscription goes unanswered
		close(reached)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c.Start(ctx)
	select {
	case <-reached:
	case <-time.After(3 * time.Second):
		t.Fatal("never reached the subscription step")
	}
	time.Sleep(100 * time.Millisecond) // let the subscription write go out unanswered
	cancel()
	waitFor(t, 3*time.Second, "ErrClosed", func() bool {
		_, err := c.Run(context.Background(), "display-message", "-p", "x")
		return errors.Is(err, ErrClosed) && c.State() == Down
	})
}

// A server that stops answering after Ready is declared wedged and the connection torn down, even though the
// stalled server keeps the client's pipes open.
func TestConnStalledServerGoesDown(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock)
	c := New(Options{Socket: sock, Timeout: time.Second})
	ctx, cancel := context.WithCancel(context.Background())
	c.Start(ctx)
	t.Cleanup(cancel)
	waitReady(t, c, 2*time.Second)
	ch, cancelN := c.Notifications()
	defer cancelN()
	spid, err := strconv.Atoi(tmuxOut(t, sock, "display-message", "-p", "#{pid}"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Kill(spid, syscall.SIGCONT) })
	syscall.Kill(spid, syscall.SIGSTOP) // this test's private server
	go c.Run(context.Background(), "display-message", "-p", "x")
	deadline := time.After(3 * time.Second) // Timeout + 2s
	for {
		select {
		case n := <-ch:
			if n.Name == "down" {
				if c.State() == Ready {
					t.Fatal("down delivered while State is still Ready")
				}
				return
			}
		case <-deadline:
			t.Fatalf("no down within Timeout+2s; State = %v", c.State())
		}
	}
}

// tmux 3.6a never answers `refresh-client -B` with %error (tried a::#{, a::#{s/a:x}, a:%99:x, a:bogus:x, a), so these
// defensive paths are tested against a fake session instead of a real server.
func TestSendSubRefusedIsAnError(t *testing.T) {
	x := newH(t)
	c := New(Options{})
	before := eventCount("tmux.control.subscribe_refused")
	done := make(chan error, 1)
	go func() { done <- c.sendSub(context.Background(), x.s, "refresh-client -B a::x") }()
	_, n := x.next(t)
	x.reply(10, n, "error", "bad subscription")
	var ce *CommandError
	select {
	case err := <-done:
		if !errors.As(err, &ce) {
			t.Fatalf("sendSub = %v, want *CommandError", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sendSub did not return")
	}
	if got := eventCount("tmux.control.subscribe_refused"); got != before+1 {
		t.Fatalf("subscribe_refused events = %d, want %d", got, before+1)
	}
}

func TestLateSubscribeRefusedClosesSession(t *testing.T) {
	x := newH(t)
	c := New(Options{})
	go c.lateSubscribe(x.s, "refresh-client -B a::x")
	_, n := x.next(t)
	x.reply(10, n, "error", "bad subscription")
	waitFor(t, 3*time.Second, "session closed", func() bool { return x.closeCount() == 1 })
}

// An unmarked pdx-control is somebody else's: stay Down, change nothing, report name_taken; once it is gone, create our own.
func TestConnNameTakenStaysDownAndUntouched(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "pdx-control", "sh", "-c", "exec sleep 600")
	tmuxOut(t, sock, "set-option", "-t", "=pdx-control:", "@mine", "x")
	before := eventCount("tmux.control.name_taken")
	c, _ := startConn(t, sock)
	waitFor(t, 2*time.Second, "name_taken event", func() bool { return eventCount("tmux.control.name_taken") > before })
	time.Sleep(300 * time.Millisecond)
	if c.State() == Ready {
		t.Fatal("attached to a session that is not ours")
	}
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:"); got != "@mine x" {
		t.Fatalf("foreign session options changed: %q", got)
	}
	if n := tmuxOut(t, sock, "list-windows", "-t", "=pdx-control:", "-F", "x"); n != "x" {
		t.Fatalf("windows changed: %q", n)
	}
	tmuxOut(t, sock, "new-session", "-d", "-s", "keep", "sh", "-c", "exec sleep 600") // keep the server alive
	tmuxOut(t, sock, "kill-session", "-t", "=pdx-control")
	c.Kick()
	waitReady(t, c, 3*time.Second)
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:", "-v", ownerOption); got != ownerValue {
		t.Fatalf("recreated session owner = %q", got)
	}
}

// The session can be swapped between the ensure check and the attach: the marker is read again over the connection.
func TestConnOwnerRecheckedAfterAttach(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "keep", "sh", "-c", "exec sleep 600") // keeps the server alive across the swap
	before := eventCount("tmux.control.name_taken")
	c := New(Options{Socket: sock})
	swapped := false
	c.afterEnsure = func() {
		if swapped {
			return
		}
		swapped = true
		tmuxOut(t, sock, "kill-session", "-t", "=pdx-control")
		newSession(t, sock, "-s", "pdx-control", "sh", "-c", "exec sleep 600")
		// a pane-level marker must not pass for the session's own
		tmuxOut(t, sock, "set-option", "-p", "-t", "=pdx-control:", ownerOption, ownerValue)
		tmuxOut(t, sock, "set-option", "-w", "-t", "=pdx-control:", ownerOption, ownerValue)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c.Start(ctx)
	waitFor(t, 3*time.Second, "name_taken event", func() bool { return eventCount("tmux.control.name_taken") > before })
	time.Sleep(300 * time.Millisecond)
	if c.State() == Ready {
		t.Fatal("stayed attached to a session swapped in after the check")
	}
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:"); got != "" {
		t.Fatalf("foreign session options changed: %q", got)
	}
}

// A marked session whose detach-on-destroy was never set (partial create) gets it filled in.
func TestConnMarkedSessionGetsDetachOnDestroy(t *testing.T) {
	sock := newSock(t)
	newSession(t, sock, "-s", "pdx-control", "sh", "-c", "exec sleep 600")
	tmuxOut(t, sock, "set-option", "-t", "=pdx-control:", ownerOption, ownerValue)
	c, _ := startConn(t, sock)
	waitReady(t, c, 2*time.Second)
	if got := tmuxOut(t, sock, "show-options", "-t", "=pdx-control:", "-v", "detach-on-destroy"); got != "on" {
		t.Fatalf("detach-on-destroy = %q, want on", got)
	}
}
