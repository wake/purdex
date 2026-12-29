package snapshot

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The tests' git, and the git of the code under test, start no automatic maintenance. A fetch leaves `git maintenance run --auto --detach`
// behind, and in these small clones that repacks after nearly every bundle; one still at work when the test ends puts files back into the
// directory t.TempDir is removing ("clone/.git: directory not empty", #4076). gitenv.Clean keeps GIT_CONFIG_GLOBAL, so one file reaches both.
func TestMain(m *testing.M) { os.Exit(runWithoutMaintenance(m)) }

func runWithoutMaintenance(m *testing.M) int {
	dir, err := os.MkdirTemp("", "wwd-snapshot-git")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(dir)
	config := filepath.Join(dir, "gitconfig")
	if err := os.WriteFile(config, []byte("[maintenance]\n\tauto = false\n"), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	os.Setenv("GIT_CONFIG_GLOBAL", config)
	return m.Run()
}

func TestGitOfTheTestsAndOfTheCodeStartsNoMaintenance(t *testing.T) {
	dir := t.TempDir()
	assert.Equal(t, "false", gitOut(t, dir, "config", "maintenance.auto"))
	out, err := git(context.Background(), "test", dir, "config", "maintenance.auto")
	require.NoError(t, err)
	assert.Equal(t, "false\n", string(out))
}
