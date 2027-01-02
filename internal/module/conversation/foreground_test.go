package conversation

import (
	"context"
	"errors"
	"fmt"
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
				te.front.set(true, nil)
				answer(t, te.call("submit", "f1", who.named), 200, "handed", "keys", "")
				if te.keys.n() != 2 || te.keys.calls[0].pane != who.pane {
					t.Fatalf("keys = %+v", te.keys.calls)
				}
				if !slices.Equal(te.front.asked, []int{who.pid, who.pid}) {
					t.Fatalf("asked about %v, want %d each time", te.front.asked, who.pid)
				}
			})
		}
	}
}

// The question is the last thing before the text: every other reason not to type is decided without it.
func TestKeysSubmit_TheForegroundIsAskedOnlyWhenAboutToType(t *testing.T) {
	te := keysEnv(t)
	var typedBefore []int
	te.mod.td.foreground = func(ctx context.Context, pid int) (bool, error) {
		typedBefore = append(typedBefore, te.keys.n())
		return te.front.ask(ctx, pid)
	}
	te.light.seq = []string{"idle", "running"} // the second reading, right before the text
	answer(t, te.submit("f2", "x"), 409, "refused", "", "no_owner_yet")
	if len(typedBefore) != 0 {
		t.Fatal("asked though nothing was going to be typed")
	}
	te.light.seq = []string{"idle"}
	answer(t, te.submit("f3", "x"), 200, "handed", "keys", "")
	if !slices.Equal(typedBefore, []int{0}) {
		t.Fatalf("asked with %v keys already sent, want once before the text", typedBefore)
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
		cmd := exec.Command(tmuxBin, append([]string{"-L", label, "-f", "/dev/null"}, args...)...)
		cmd.Env = env
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("tmux %v: %v %s", args, err, out)
		}
	}
	run("new-session", "-d", "-s", "fg", bash, "--noprofile", "--norc", "-i")
	t.Cleanup(func() { run("kill-server") })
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
