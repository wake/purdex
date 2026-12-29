package tmux

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"reflect"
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
	for _, args := range [][]string{{"new-session", "-d", "-s", "side", "/bin/sh"}, {"set-option", "-s", "exit-empty", "off"}} {
		if out, err := exec.Command("tmux", args...).CombinedOutput(); err != nil {
			t.Skipf("tmux %v: %v %s", args, err, out)
		}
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
	if err != nil || string(out) != control.DedicatedSession()+"\nside\n工作\n" { // the connection's own session stays after it closes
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

// sameBothWays runs one read through an executor with no connection and one with a Ready connection, against the same server, and
// requires the same value, the same nil-ness of the error and the same classification of it.
func sameBothWays(t *testing.T, rig *controlRig, name string, call func(*RealExecutor) (any, error)) {
	t.Helper()
	want, werr := call(rig.plain)
	got, gerr := call(rig.ctl)
	// A server this new still changes by itself: tmux renames each window as its command starts (kernel_task, tmux, zsh → bash), so
	// the two reads may see different states. They are comparable only when a second fork read says the same as the first. (#4076)
	for range 20 {
		again, aerr := call(rig.plain)
		if reflect.DeepEqual(again, want) && (aerr == nil) == (werr == nil) {
			break
		}
		want, werr = again, aerr
		got, gerr = call(rig.ctl)
	}
	if (werr == nil) != (gerr == nil) || errors.Is(werr, ErrNoSession) != errors.Is(gerr, ErrNoSession) {
		t.Errorf("%s: fork err %v, control err %v", name, werr, gerr)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: fork %#v, control %#v", name, want, got)
	}
}

func TestBoundedReadsSameOverControl(t *testing.T) {
	rig := newControlRig(t)
	ctx := context.Background()
	reads := boundedReadCalls(ctx)
	fb := eventTotal("tmux.ctl.fallback")
	for name, call := range reads {
		before := tagTotal("tmux.read")
		_, _ = call(rig.ctl)
		if got := tagTotal("tmux.read"); got != before {
			t.Errorf("%s: forked tmux with a Ready connection", name)
		}
		sameBothWays(t, rig, name, call)
	}
	if n := eventTotal("tmux.ctl.fallback") - fb; n != 0 {
		t.Errorf("tmux.ctl.fallback = %d: some read was not answered over the connection", n)
	}
}

func boundedReadCalls(ctx context.Context) map[string]func(*RealExecutor) (any, error) {
	return map[string]func(*RealExecutor) (any, error){
		"ListSessions": func(r *RealExecutor) (any, error) { return r.ListSessions(ctx) },
		"ListSessionsDetailed": func(r *RealExecutor) (any, error) {
			d, ok, err := r.ListSessionsDetailed(ctx)
			return []any{d, ok}, err
		},
		"ActivePaneMetadata":         func(r *RealExecutor) (any, error) { return r.ActivePaneMetadata(ctx, "工作") },
		"ActivePaneMetadata missing": func(r *RealExecutor) (any, error) { return r.ActivePaneMetadata(ctx, "nosuch") },
		"PaneIdentity":               func(r *RealExecutor) (any, error) { return r.PaneIdentity(ctx, "=工作:", "@tag") },
		"PaneIdentity no session":    func(r *RealExecutor) (any, error) { return r.PaneIdentity(ctx, "=nosuch:", "@tag") },
		"PaneIdentity no pane":       func(r *RealExecutor) (any, error) { return r.PaneIdentity(ctx, "%999", "@tag") },
		"HasSessionContext":          func(r *RealExecutor) (any, error) { return r.HasSessionContext(ctx, "工作") },
		"HasSessionContext missing":  func(r *RealExecutor) (any, error) { return r.HasSessionContext(ctx, "nosuch") },
		"PaneSessionNameCtx":         func(r *RealExecutor) (any, error) { return r.PaneSessionNameCtx(ctx, "=工作:") },
		"PaneSessionID":              func(r *RealExecutor) (any, error) { return r.PaneSessionID(ctx, "=工作:") },
		"PaneSessionID missing":      func(r *RealExecutor) (any, error) { return r.PaneSessionID(ctx, "=nosuch:") },
		"ListAllPanes":               func(r *RealExecutor) (any, error) { return r.ListAllPanes(ctx) },
		"ListPanePlacements":         func(r *RealExecutor) (any, error) { return r.ListPanePlacements(ctx) },
		"ActivePanePIDCtx":           func(r *RealExecutor) (any, error) { return r.ActivePanePIDCtx(ctx, "=工作:") },
		"WindowSize": func(r *RealExecutor) (any, error) {
			w, h, err := r.WindowSize(ctx, "=工作:")
			return []any{w, h}, err
		},
		"StatusRows":             func(r *RealExecutor) (any, error) { return r.StatusRows(ctx, "=工作:") },
		"ShowGlobalOption":       func(r *RealExecutor) (any, error) { return r.ShowGlobalOption(ctx, "status") },
		"ShowGlobalOption unset": func(r *RealExecutor) (any, error) { return r.ShowGlobalOption(ctx, "@nothing") },
	}
}

// With the connection up the server always holds its dedicated session, so "no user sessions" lists just that one.
func TestListSessionsWithNoUserSessionsIsTheSameBothWays(t *testing.T) {
	rig := newControlRig(t)
	for _, n := range []string{"工作", "side"} {
		if out, err := exec.Command("tmux", "kill-session", "-t", "="+n).CombinedOutput(); err != nil {
			t.Fatalf("kill-session %s: %v %s", n, err, out)
		}
	}
	ctx := context.Background()
	sameBothWays(t, rig, "ListSessions", func(r *RealExecutor) (any, error) { return r.ListSessions(ctx) })
	sameBothWays(t, rig, "ListSessionsDetailed", func(r *RealExecutor) (any, error) {
		d, ok, err := r.ListSessionsDetailed(ctx)
		return []any{d, ok}, err
	})
	if s, err := rig.ctl.ListSessions(ctx); err != nil || len(s) != 1 || s[0].Name != control.DedicatedSession() {
		t.Fatalf("ListSessions = %v, %v; want only %s", s, err, control.DedicatedSession())
	}
}

func untimedReadCalls(paneID string) map[string]func(*RealExecutor) (any, error) {
	return map[string]func(*RealExecutor) (any, error){
		"HasSession":         func(r *RealExecutor) (any, error) { return r.HasSession("工作"), nil },
		"HasSession missing": func(r *RealExecutor) (any, error) { return r.HasSession("nosuch"), nil },
		"HasPane":            func(r *RealExecutor) (any, error) { return r.HasPane(paneID) },
		"HasPane missing":    func(r *RealExecutor) (any, error) { return r.HasPane("%999") },
		"PaneCurrentPath":    func(r *RealExecutor) (any, error) { return r.PaneCurrentPath("=工作:") },
		"PanePID":            func(r *RealExecutor) (any, error) { return r.PanePID("=工作:") },
		"PanePID missing":    func(r *RealExecutor) (any, error) { return r.PanePID("=nosuch:") },
		"PaneSize": func(r *RealExecutor) (any, error) {
			c, rows, err := r.PaneSize("=工作:")
			return []any{c, rows}, err
		},
		"ShowWindowOption":       func(r *RealExecutor) (any, error) { return r.ShowWindowOption("automatic-rename") },
		"ShowWindowOption unset": func(r *RealExecutor) (any, error) { return r.ShowWindowOption("@nothing") },
		"ShowHooksGlobal":        func(r *RealExecutor) (any, error) { return r.ShowHooksGlobal() },
	}
}

func TestUntimedReadsSameOverControl(t *testing.T) {
	rig := newControlRig(t)
	out, err := exec.Command("tmux", "list-panes", "-t", "=工作:", "-F", "#{pane_id}").Output()
	if err != nil {
		t.Fatal(err)
	}
	fb := eventTotal("tmux.ctl.fallback")
	for name, call := range untimedReadCalls(string(bytes.TrimSpace(out))) {
		before := tagTotal("tmux.read") + tagTotal("tmux.cmd")
		_, _ = call(rig.ctl)
		if got := tagTotal("tmux.read") + tagTotal("tmux.cmd"); got != before {
			t.Errorf("%s: forked tmux with a Ready connection", name)
		}
		sameBothWays(t, rig, name, call)
	}
	if n := eventTotal("tmux.ctl.fallback") - fb; n != 0 {
		t.Errorf("tmux.ctl.fallback = %d: some read was not answered over the connection", n)
	}
}

// Each read the connection must not take still forks: the captures (a whole screen of text, through the one shared connection, would
// stall every other read behind it) and the writes. A Ready connection does not change them.
func TestReadsThatStayForkedStillFork(t *testing.T) {
	rig := newControlRig(t)
	calls := map[string]func() error{
		"CapturePaneContent":  func() error { _, err := rig.ctl.CapturePaneContent("=工作:", 5); return err },
		"CapturePaneRange":    func() error { _, err := rig.ctl.CapturePaneRange("=工作:", 0, 3); return err },
		"CapturePaneTopLines": func() error { _, err := rig.ctl.CapturePaneTopLines("=工作:", 3); return err },
	}
	for name, call := range calls {
		cmd, ctlRead := tagTotal("tmux.cmd"), ctlReadTotal()
		if err := call(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := tagTotal("tmux.cmd"); got != cmd+1 {
			t.Errorf("%s: tmux.cmd %d -> %d, want +1 (it must fork)", name, cmd, got)
		}
		if got := ctlReadTotal(); got != ctlRead {
			t.Errorf("%s: a tmux.ctl.read.* event moved: it went over the connection", name)
		}
	}
	if st := rig.ctl.ServerState(); st != ServerUp {
		t.Errorf("ServerState = %v, want ServerUp", st)
	}
}

func ctlReadTotal() (n int64) {
	for _, s := range execstat.Events() {
		if len(s.Name) > len("tmux.ctl.read.") && s.Name[:len("tmux.ctl.read.")] == "tmux.ctl.read." {
			n += s.Total
		}
	}
	return n
}

// stuckRun is a connection that is Ready but never answers: it blocks until the ctx it was given ends.
func stuckRun(ctx context.Context, _ ...string) (string, error) {
	<-ctx.Done()
	return "", ctx.Err()
}

func TestStuckConnectionLeavesHalfTheBudgetForTheFork(t *testing.T) {
	newControlRig(t) // only for the private tmux server and its session
	r := &RealExecutor{run: stuckRun}

	t.Run("HasSession", func(t *testing.T) {
		before := eventTotal("tmux.ctl.fallback")
		t0 := time.Now()
		if !r.HasSession("工作") {
			t.Fatal("HasSession = false for an existing session")
		}
		if d := time.Since(t0); d > 4*time.Second {
			t.Fatalf("took %v", d)
		}
		if got := eventTotal("tmux.ctl.fallback") - before; got != 1 {
			t.Fatalf("fallback events = %d, want 1", got)
		}
	})

	t.Run("ListSessions", func(t *testing.T) {
		before := eventTotal("tmux.ctl.fallback")
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		ss, err := r.ListSessions(ctx)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, s := range ss {
			found = found || s.Name == "工作"
		}
		if !found {
			t.Fatalf("sessions = %v", ss)
		}
		if got := eventTotal("tmux.ctl.fallback") - before; got != 1 {
			t.Fatalf("fallback events = %d, want 1", got)
		}
	})

	t.Run("caller ctx already ended", func(t *testing.T) {
		forks, fb := tagTotal("tmux.read"), eventTotal("tmux.ctl.fallback")
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := r.read(ctx, "tmux.read.X", "list-sessions"); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if tagTotal("tmux.read") != forks || eventTotal("tmux.ctl.fallback") != fb {
			t.Fatal("a cancelled caller forked")
		}
	})
}

// Without a UTF-8 locale a forked tmux without -u turns TAB and CJK into "_"; the fork path must agree with the control connection.
func TestForkReadWithoutLocaleKeepsTabsAndCJK(t *testing.T) {
	newControlRig(t) // only for the private tmux server and its session
	for _, k := range []string{"LANG", "LC_ALL", "LC_CTYPE"} {
		t.Setenv(k, "")
	}
	ss, err := NewRealExecutor().ListSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range ss {
		if s.Name == "工作" {
			return
		}
	}
	t.Fatalf("sessions = %v", ss)
}
