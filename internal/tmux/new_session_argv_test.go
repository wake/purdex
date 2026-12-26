package tmux

import (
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
