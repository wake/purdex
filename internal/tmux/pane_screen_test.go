package tmux

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fakeTmuxScript puts a tmux that runs body first on PATH.
func fakeTmuxScript(t *testing.T, body string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// The identity and the text are one invocation's answer: the script runs once and gets both commands.
func TestPaneScreen_OneInvocationAnswersBoth(t *testing.T) {
	fakeTmuxScript(t, `case "$*" in *"display-message -p -t %5"*" ; capture-pane -p -t %5") ;; *) exit 3;; esac
printf '86338:1791397025 $0 %%5 [`+testTag+`] /w\nline one\nline two\n'`)
	id, screen, err := NewRealExecutor().PaneScreen(context.Background(), "%5", "@pdx_spawn_op")
	want := PaneIdentity{Instance: "86338:1791397025", SessionID: "$0", PaneID: "%5", Tag: testTag, Cwd: "/w"}
	if err != nil || id != want || screen != "line one\nline two\n" {
		t.Fatalf("got %+v %q %v", id, screen, err)
	}
}

// A tmux that does not answer is killed when the context ends, not left behind: Output returns only once the child is reaped.
func TestPaneScreen_EndsWithItsContext(t *testing.T) {
	fakeTmuxScript(t, "exec sleep 30")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, screen, err := NewRealExecutor().PaneScreen(ctx, "%5", "@pdx_spawn_op")
	if !errors.Is(err, context.DeadlineExceeded) || screen != "" || time.Since(start) > 10*time.Second {
		t.Fatalf("err %v after %v", err, time.Since(start))
	}
}
