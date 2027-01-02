package peers

import (
	"os"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/slashcmds"
)

// The process that only asks claude for its command list writes a registry file like any other, and is no session.
func TestReadRegistry_SlashQueryProcessIsNoSession(t *testing.T) {
	query := append([]string{"claude"}, slashcmds.Args("")...)
	worker := []string{"claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--setting-sources", "", "--strict-mcp-config", "--permission-mode", "acceptEdits", "--tools", "Read"}
	i := slices.Index(query, "--strict-mcp-config")
	for _, c := range []struct {
		name string
		argv []string
		want int
	}{
		{"query", query, 0},
		{"plain print", []string{"claude", "-p", "hello"}, 1},
		{"worker", worker, 1},
		{"one word less", slices.Delete(slices.Clone(query), i, i+1), 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			writeFixture(t, dir, "76973.json", fixture76973)
			live := infoLiveness(func(int) (agent.ProcessInfo, error) {
				return agent.ProcessInfo{Argv: c.argv, StartTime: wantProcStart}, nil
			})
			entries, diag, err := ReadRegistryDiag(dir, live)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != c.want || diag.Dead != 0 || len(diag.Unknown) != 0 {
				t.Errorf("entries=%d dead=%d unknown=%d, want %d 0 0", len(entries), diag.Dead, len(diag.Unknown), c.want)
			}
		})
	}
	t.Run("ended, file left", func(t *testing.T) {
		dir := t.TempDir()
		writeFixture(t, dir, "76973.json", fixture76973)
		live := infoLiveness(func(int) (agent.ProcessInfo, error) { return agent.ProcessInfo{}, os.ErrProcessDone })
		live.PidAlive = func(int) bool { return false }
		_, diag, err := ReadRegistryDiag(dir, live)
		if err != nil || diag.Dead != 1 {
			t.Errorf("dead=%d err=%v, want 1", diag.Dead, err)
		}
	})
}
