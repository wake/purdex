package conversation

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// tFront is the foreground question, faked: it records the pids asked about.
type tFront struct {
	mu    sync.Mutex
	front bool
	err   error
	asked []int
}

func (f *tFront) ask(_ context.Context, pid int) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, pid)
	return f.front, f.err
}

func (f *tFront) set(front bool, err error) {
	f.mu.Lock()
	f.front, f.err = front, err
	f.mu.Unlock()
}

// Blind typing goes only to a Claude that is in the terminal's foreground (spec §2.3), whether or not the conversation was
// named and however many agents there are. A refusal types nothing and keeps nothing, so the same id can be sent again.
func TestKeysSubmit_OnlyTheForegroundClaudeIsTypedInto(t *testing.T) {
	for _, who := range []struct {
		name, named, pane string
		pid               int
		two               bool
	}{
		{"one agent, unnamed", "", "%5", 100, false},
		{"one agent, named", sid, "%5", 100, false},
		{"two agents, unnamed takes the newest", "", "%6", 200, true},
		{"two agents, named", sid, "%5", 100, true},
	} {
		for _, c := range []struct {
			name   string
			front  bool
			err    error
			status int
			code   string
		}{
			{"not in front", false, nil, 409, "not_in_front"},
			{"cannot tell", false, errors.New("ps failed"), 503, "owner_lookup_failed"},
		} {
			t.Run(who.name+", "+c.name, func(t *testing.T) {
				te := keysEnv(t)
				if who.two {
					te.mod.td.owners = lists(owners(ownerB, tOwner), owners(ownerB, tOwner))
					if who.named == "" {
						te.panes.panes = owners(ownerB)
					}
				}
				te.front.set(c.front, c.err)
				errOf(t, te.call("submit", "f1", who.named), c.status, c.code)
				if te.keys.n() != 0 {
					t.Fatalf("keys = %+v", te.keys.calls)
				}
				owner := sid
				if who.pid == ownerB.PID {
					owner = ownerB.SessionID
				}
				if all, _ := te.mod.stages.snapshot(owner, time.Now()); len(all) != 1 || all[0].Stage != stageFailed {
					t.Fatalf("stages = %+v, want one failed", all)
				}
				te.front.set(true, nil)
				answer(t, te.call("submit", "f1", who.named), 200, "handed", "keys", "")
				if te.keys.n() != 2 || te.keys.calls[0].pane != who.pane {
					t.Fatalf("keys = %+v", te.keys.calls)
				}
				if !slices.Equal(te.front.asked, []int{who.pid, who.pid, who.pid}) { // the refusal once, the send twice
					t.Fatalf("asked about %v, want %d each time", te.front.asked, who.pid)
				}
			})
		}
	}
}

// Asked twice when typing, before the text and before the Enter; a request that is not going to type never asks.
func TestKeysSubmit_TheForegroundIsAskedOnlyWhenAboutToType(t *testing.T) {
	te := keysEnv(t)
	var typedBefore []int
	te.mod.td.foreground = func(ctx context.Context, pid int) (bool, error) {
		typedBefore = append(typedBefore, te.keys.n())
		return te.front.ask(ctx, pid)
	}
	te.light.seq = []string{"running"}
	answer(t, te.submit("f2", "x"), 409, "refused", "", "no_owner_yet")
	te.light.seq = []string{"idle"}
	errOf(t, te.submit("f2b", strings.Repeat("x", maxPromptBytes-3)+" @a"), 400, "too_long")
	if len(typedBefore) != 0 {
		t.Fatal("asked though nothing was going to be typed")
	}
	answer(t, te.submit("f3", "x"), 200, "handed", "keys", "")
	answer(t, te.submit("f3", "x"), 200, "handed", "keys", "") // a replay asks nothing
	if !slices.Equal(typedBefore, []int{0, 1}) {
		t.Fatalf("asked with %v keys already sent, want before the text and before the Enter", typedBefore)
	}
}

// The question takes time: the light and the mod are read after it, so what changed meanwhile still blocks the typing.
func TestKeysSubmit_WhatChangedDuringTheForegroundQuestionStillBlocks(t *testing.T) {
	for _, c := range []struct {
		name   string
		during func(te *tenv)
	}{
		{"the light turned running", func(te *tenv) { te.light.seq = []string{"running"} }},
		{"a mod connected and left again", func(te *tenv) {
			te.owners.mu.Lock()
			te.owners.m[sid] = "mod1"
			te.owners.mu.Unlock()
			te.mod.td.q.HasOwner(sid) // what the mod's poll records
			te.owners.drop()
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			te := keysEnv(t)
			te.skew.Store(int64(2 * time.Hour)) // the fake mod is already polling: move its clock, do not replace it
			te.mod.tune.keysAfter = time.Hour
			te.mod.td.foreground = func(ctx context.Context, pid int) (bool, error) {
				c.during(te)
				return te.front.ask(ctx, pid)
			}
			answer(t, te.submit("f5", "x"), 409, "refused", "", "no_owner_yet")
			if te.keys.n() != 0 || len(te.front.asked) != 1 { // once: the change happened, and no gate before it refused
				t.Fatalf("keys = %+v, asked %v", te.keys.calls, te.front.asked)
			}
		})
	}
}

// Nothing is claimed while the question is out: the same id is not told "unknown", and after a refusal it can be sent.
func TestKeysSubmit_NothingIsClaimedWhileTheForegroundIsAsked(t *testing.T) {
	te := keysEnv(t)
	entered, release := make(chan struct{}, 1), make(chan struct{})
	let := sync.OnceFunc(func() { close(release) })
	defer let() // every way out frees the stub
	te.mod.td.foreground = func(ctx context.Context, pid int) (bool, error) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return te.front.ask(ctx, pid)
	}
	te.front.set(false, nil)
	send := func() <-chan *httptest.ResponseRecorder {
		c := make(chan *httptest.ResponseRecorder, 1)
		go func() { c <- te.submit("f6", "x") }()
		return c
	}
	deadline := time.After(30 * time.Second) // only a regression waits it out
	first := send()
	select {
	case <-entered:
	case w := <-first:
		t.Fatalf("returned without asking: %d %s", w.Code, w.Body.String())
	case <-deadline:
		t.Fatal("never asked")
	}
	select {
	case w := <-send(): // waits for the pane lock the first one holds, then gives up
		if w.Code != 429 {
			t.Fatalf("second = %d %s, want busy", w.Code, w.Body.String())
		}
	case <-deadline:
		t.Fatal("the second request did not come back")
	}
	let()
	select {
	case w := <-first:
		if w.Code != 409 {
			t.Fatalf("first = %d %s", w.Code, w.Body.String())
		}
	case <-deadline:
		t.Fatal("the first request did not come back")
	}
	te.front.set(true, nil)
	answer(t, te.submit("f6", "x"), 200, "handed", "keys", "")
}

// A Claude suspended between the text and the Enter: the shell must not get the Enter.
func TestKeysSubmit_NoEnterUnlessStillInTheForeground(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
	}{{"not in front", nil}, {"cannot tell", errors.New("ps failed")}} {
		t.Run(c.name, func(t *testing.T) {
			te := keysEnv(t)
			te.keys.onCall = func(keyCall) { te.front.set(false, c.err) }
			answer(t, te.submit("f7", "x"), 409, "refused", "", "text_left_in_terminal")
			te.front.set(true, nil)
			answer(t, te.submit("f7", "x"), 200, "unknown", "keys", "")
			if te.keys.n() != 1 || te.keys.calls[0].keys[0] != "x" || len(te.front.asked) != 2 {
				t.Fatalf("keys = %+v, asked %v", te.keys.calls, te.front.asked)
			}
		})
	}
}

// With the mod, a suspended Claude does not answer, so the question is never asked.
func TestTypedRoutes_WithTheModTheForegroundIsNeverAsked(t *testing.T) {
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		te.front.set(false, nil)
		r.ok(t, te.call(r.name, "f4", sid))
		if len(te.front.asked) != 0 {
			t.Fatalf("asked about %v", te.front.asked)
		}
	})
}

func TestParseForeground(t *testing.T) {
	for _, c := range []struct {
		out        string
		front, bad bool
	}{
		{"  812   812\n", true, false},
		{"812 900\n", false, false},
		{"812 -1\n", false, false}, // no controlling terminal
		{"812 0\n", false, false},
		{"", false, true},
		{"812\n", false, true},
		{"812 812 812\n", false, true},
		{"- -\n", false, true},
		{"0 0\n", false, true},
	} {
		got, err := parseForeground(c.out)
		if got != c.front || (err != nil) != c.bad {
			t.Errorf("parseForeground(%q) = %v, %v", c.out, got, err)
		}
	}
}

func TestInForeground_APidThatIsNotOneCannotBeTold(t *testing.T) {
	for _, pid := range []int{0, -1} {
		if _, err := inForeground(context.Background(), pid); err == nil {
			t.Errorf("pid %d: no error", pid)
		}
	}
}

func waitFor(t *testing.T, what string, f func() bool) {
	t.Helper()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	deadline := time.After(time.Minute) // a busy host: long, and only a failure waits it out
	for !f() {
		select {
		case <-tick.C:
		case <-deadline:
			t.Fatalf("timed out: %s", what)
		}
	}
}

// The real ps against real job control, in a tmux server of this test's own: a Ctrl-Z'd process is not in front, the one
// started after it is.
func TestInForeground_RealPsInAPrivateTmux(t *testing.T) {
	tmuxBin, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("no tmux")
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("no bash")
	}
	label := fmt.Sprintf("pdx-fg-%d", os.Getpid())
	env := slices.DeleteFunc(os.Environ(), func(e string) bool {
		return strings.HasPrefix(e, "TMUX=") || strings.HasPrefix(e, "TMUX_PANE=")
	})
	run := func(args ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute) // its own: a wedged server must not hang the run
		defer cancel()
		cmd := exec.CommandContext(ctx, tmuxBin, append([]string{"-L", label, "-f", "/dev/null"}, args...)...)
		cmd.Env = env
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("tmux %v: %v %s", args, err, out)
		}
	}
	run("new-session", "-d", "-s", "fg", bash, "--noprofile", "--norc", "-i")
	t.Cleanup(func() {
		run("kill-server")
		// tmux leaves the socket file behind; this is the one of this test's own -L name, where tmux puts it.
		base := os.Getenv("TMUX_TMPDIR")
		if base == "" {
			base = "/tmp"
		}
		sock := filepath.Join(base, fmt.Sprintf("tmux-%d", os.Getuid()), label)
		if err := os.Remove(sock); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Errorf("remove %s: %v", sock, err)
		}
	})
	dir := t.TempDir()
	start := func(name string) (pid int) {
		t.Helper()
		file := filepath.Join(dir, name)
		run("send-keys", "-t", "fg", fmt.Sprintf(`sh -c 'echo $$ > "%s"; exec sleep 300'`, file), "Enter")
		waitFor(t, name+" started", func() bool {
			b, err := os.ReadFile(file)
			if err != nil || !strings.HasSuffix(string(b), "\n") {
				return false
			}
			pid, err = strconv.Atoi(strings.TrimSpace(string(b)))
			return err == nil
		})
		return pid
	}
	is := func(pid int, want bool, what string) {
		t.Helper()
		waitFor(t, what, func() bool {
			got, err := inForeground(context.Background(), pid)
			return err == nil && got == want
		})
	}
	first := start("first")
	is(first, true, "the first is in front")
	run("send-keys", "-t", "fg", "C-z")
	is(first, false, "the suspended one is not in front")
	second := start("second")
	is(second, true, "the second is in front")
	is(first, false, "the first stays behind")
}

// The daemon's own wiring (not the fakes'): a nil question would panic on the first blind send.
func TestTypedDeps_TheDaemonsServicesAskTheRealForeground(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{}, Tmux: tmux.NewRealExecutor(), Registry: core.NewServiceRegistry()})
	c.Registry.Register(promptq.Key, promptq.New(&tOwners{}))
	c.Registry.Register(session.RegistryKey, tSessions{tInst})
	c.Registry.Register(agent.OwnerResolverKey, tResolver{})
	c.Registry.Register(agentKey, &tPanes{})
	td := (&Module{core: c}).typedDeps()
	if td == nil || td.foreground == nil {
		t.Fatalf("typed deps = %+v", td)
	}
	if _, err := td.foreground(context.Background(), 0); err == nil {
		t.Fatal("not inForeground: no pid must be an error")
	}
}
