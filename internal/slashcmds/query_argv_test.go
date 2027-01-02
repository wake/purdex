package slashcmds

import (
	"context"
	"os"
	"os/exec"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/agent"
)

func TestIsQueryArgv(t *testing.T) {
	with := func(s string) []string { return append([]string{"/opt/some dir/claude"}, Args(s)...) }
	// what darwin's reader gives: words split on white space, empty ones gone
	darwin := func(argv []string) []string { return slices.DeleteFunc(argv, func(a string) bool { return a == "" }) }
	without := func(argv []string, word string) []string {
		i := slices.Index(argv, word)
		return slices.Delete(argv, i, i+1)
	}
	for name, argv := range map[string][]string{
		"user sources":        with(SourcesUser),
		"empty sources":       with(""),
		"darwin user":         darwin(with(SourcesUser)),
		"darwin empty":        darwin(with("")),
		"script under a node": append([]string{"node", "/x/cli.js"}, Args("")...),
	} {
		if !IsQueryArgv(argv) {
			t.Errorf("%s not recognised: %q", name, argv)
		}
	}
	// adapter/claude.go and sandbox/profile.go of Nexen v0.28.0, a standard turn and a handoff one
	worker := []string{"claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--include-hook-events", "--include-partial-messages", "--model", "opus"}
	for name, argv := range map[string][]string{
		"empty":            nil,
		"plain print":      {"claude", "-p", "hello"},
		"worker":           append(slices.Clone(worker), "--setting-sources", "", "--strict-mcp-config", "--permission-mode", "acceptEdits", "--tools", "Read,Edit"),
		"handoff worker":   append(slices.Clone(worker), "--setting-sources", "user,project,local", "--permission-mode", "default", "--tools", ""),
		"one word less":    without(with(SourcesUser), "--strict-mcp-config"),
		"last word less":   darwin(without(with(""), "--tools")),
		"one word more":    append(with(SourcesUser), "--verbose"),
		"one word inside":  slices.Insert(with(SourcesUser), 7, "--include-hook-events"),
		"other sources":    with("project"),
		"resumed session":  append([]string{"claude", "--resume", "0b1c"}, Args(SourcesUser)...),
		"settings changed": append(without(with(""), `{"disableAllHooks":true}`), "{}"),
	} {
		if IsQueryArgv(argv) {
			t.Errorf("%s taken for a query: %q", name, argv)
		}
	}
}

// The real reader's view of a real process started with these arguments.
func TestIsQueryArgvOfARealProcess(t *testing.T) {
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, sources := range []string{SourcesUser, ""} {
		ctx, cancel := context.WithCancel(context.Background())
		cmd := exec.CommandContext(ctx, bin, Args(sources)...)
		cmd.Env = []string{"FAKE_CLAUDE=hold"}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		info, err := agent.ReadProcessInfo(cmd.Process.Pid)
		cancel()
		_ = cmd.Wait()
		if err != nil {
			t.Fatal(err)
		}
		if !IsQueryArgv(info.Argv) {
			t.Errorf("sources %q: not recognised: %q", sources, info.Argv)
		}
	}
}
