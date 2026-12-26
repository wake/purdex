package tmux

import (
	"os"
	"os/exec"
	"reflect"
	"testing"

	"github.com/wake/purdex/internal/claudeenv"
)

// Pins the argv new-session gets when no account env is passed, so that adding env never changes the plain path.
func TestNewSessionArgv_PinnedWithoutEnv(t *testing.T) {
	prefix := claudeenv.TmuxGlobalUnsetArgs()
	if got, want := plainNewSessionArgs("tm-abc", "/w"), append(append([]string{}, prefix...), "new-session", "-d", "-s", "tm-abc", "-c", "/w"); !reflect.DeepEqual(got, want) {
		t.Fatalf("plain argv = %q, want %q", got, want)
	}
	got, err := newSessionTaggedArgs("tm-abc", "/w", "@pdx_spawn_op", testTag)
	if err != nil {
		t.Fatal(err)
	}
	want := append(append([]string{}, prefix...), "new-session", "-d", "-s", "tm-abc", "-c", "/w", "-P", "-F", "#{session_id} #{pid}:#{start_time}", ";", "set-option", "@pdx_spawn_op", testTag)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("tagged argv = %q, want %q", got, want)
	}
}

func TestNewSessionArgv_EnvRightAfterNewSession(t *testing.T) {
	prefix := claudeenv.TmuxGlobalUnsetArgs()
	got := plainNewSessionArgs("tm-abc", "/w", "FOO=bar", "A_1=")
	want := append(append([]string{}, prefix...), "new-session", "-e", "FOO=bar", "-e", "A_1=", "-d", "-s", "tm-abc", "-c", "/w")
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("plain = %q", got)
	}
	got, err := newSessionTaggedArgs("tm-abc", "/w", "@pdx_spawn_op", testTag, "FOO=bar")
	want = append(append([]string{}, prefix...), "new-session", "-e", "FOO=bar", "-d", "-s", "tm-abc", "-c", "/w", "-P", "-F", "#{session_id} #{pid}:#{start_time}", ";", "set-option", "@pdx_spawn_op", testTag)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("tagged = %q %v", got, err)
	}
}

func TestNewSession_BadEnvIsRefusedAndNothingIsCreated(t *testing.T) {
	for _, bad := range []string{"foo=bar", "FOO", "1A=x", "A=b\nc", "=x", "A B=c"} {
		f := NewFakeExecutor()
		if err := f.NewSessionContext(t.Context(), "s", "/w", bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
		if _, _, err := f.NewSessionTaggedContext(t.Context(), "s", "/w", "@pdx_spawn_op", testTag, bad); err == nil {
			t.Errorf("tagged %q accepted", bad)
		}
		if _, err := newSessionTaggedArgs("s", "/w", "@pdx_spawn_op", testTag, bad); err == nil {
			t.Errorf("args %q accepted", bad)
		}
		if has, _ := f.HasSessionContext(t.Context(), "s"); has {
			t.Errorf("%q left a session", bad)
		}
	}
}

func TestFakeExecutor_RecordsSessionEnv(t *testing.T) {
	f := NewFakeExecutor()
	if err := f.NewSessionContext(t.Context(), "s", "/w", "FOO=bar"); err != nil {
		t.Fatal(err)
	}
	if v, ok, _ := f.SessionEnvValue("s", "FOO"); !ok || v != "bar" {
		t.Fatalf("FOO = %q %v", v, ok)
	}
	if _, ok, _ := f.SessionEnvValue("s", "NOPE"); ok {
		t.Fatal("NOPE set")
	}
	if err := f.KillSession("s"); err != nil {
		t.Fatal(err)
	}
	if err := f.NewSessionContext(t.Context(), "s", "/w"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := f.SessionEnvValue("s", "FOO"); ok {
		t.Fatal("a session made again under the name kept the old one's FOO")
	}
}

// Real tmux on a private socket dir (TMUX_TMPDIR), through the real executor: -e reaches the session on both create
// paths, the tagged -P line and option still work, and SessionEnvValue tells a value from none.
func TestRealNewSession_EnvAndSessionEnvValue(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux is not installed")
	}
	dir, err := os.MkdirTemp("/tmp", "pdxacc")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMUX_TMPDIR", dir)
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")
	t.Cleanup(func() {
		exec.Command("tmux", "-f", "/dev/null", "kill-server").Run() // only the server in dir
		os.RemoveAll(dir)
	})
	r := &RealExecutor{}
	ctx := t.Context()
	if err := r.NewSessionContext(ctx, "plain", "/tmp", "FOO=bar", "EMPTY="); err != nil {
		t.Fatal(err)
	}
	id, inst, err := r.NewSessionTaggedContext(ctx, "tagged", "/tmp", "@pdx_spawn_op", testTag, "FOO=baz")
	if err != nil || id == "" || inst == "" {
		t.Fatalf("tagged = %q %q %v", id, inst, err)
	}
	if p, err := r.PaneIdentity(ctx, "=tagged:", "@pdx_spawn_op"); err != nil || p.Tag != testTag {
		t.Fatalf("tag = %+v %v", p, err)
	}
	for _, c := range []struct {
		s, k, v string
		ok      bool
	}{
		{"plain", "FOO", "bar", true}, {"plain", "EMPTY", "", true}, {"tagged", "FOO", "baz", true}, {"plain", "NOPE", "", false},
	} {
		if v, ok, err := r.SessionEnvValue(c.s, c.k); err != nil || v != c.v || ok != c.ok {
			t.Errorf("%s %s = %q %v %v", c.s, c.k, v, ok, err)
		}
	}
	if err := r.NewSessionContext(ctx, "bad", "/tmp", "lower=x"); err == nil {
		t.Error("bad env accepted")
	}
}
