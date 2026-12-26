package main

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
)

type fakeAccountDirs struct {
	dirs map[string][]string
	list []accounts.Account
}

func (f *fakeAccountDirs) Dirs(p string) []string            { return f.dirs[p] }
func (f *fakeAccountDirs) List() ([]accounts.Account, error) { return f.list, nil }

func TestQuotaAccountsSourcesAndSelected(t *testing.T) {
	c := core.New(core.CoreDeps{Config: &config.Config{DataDir: t.TempDir(), Token: "t"}})
	sources, selected := quotaAccounts(c, "/h", "")
	assert.Empty(t, sources(), "no accounts module")
	assert.Equal(t, "", selected("claude"))

	f := &fakeAccountDirs{dirs: map[string][]string{"claude": {"/d/a"}, "codex": {"/d/c"}}, list: []accounts.Account{
		{ID: "default", Provider: "claude"},
		{ID: "aaaaaaaa", Provider: "claude", Dir: "/d/a", Selected: true},
		{ID: "default", Provider: "codex", Dir: "/h/.codex", Selected: true}}}
	c.Registry.Register(accounts.EnvKey, f)
	first := sources()
	if assert.Len(t, first, 2) {
		assert.Equal(t, "claude:/d/a", first[0].Key())
		assert.Equal(t, "codex:/d/c", first[1].Key())
		assert.Same(t, first[0], sources()[0], "built once per directory")
	}
	assert.Equal(t, "/d/a", selected("claude"))
	assert.Equal(t, "", selected("codex"), "the default account is no directory")

	f.dirs["claude"] = nil
	assert.Len(t, sources(), 1, "a removed account is gone")
}
