package main

import (
	"sync"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/quota"
	"lab.protype.tw/wake/nexen/hostcred"
)

// accountDirs is what the quota module asks the accounts module for (the registry value is the accounts store).
type accountDirs interface {
	Dirs(provider string) []string
	List() ([]accounts.Account, error)
}

// quotaAccounts builds the two functions quotamod.WithAccounts takes. The accounts module is looked up on every call, so a module
// that is off, or comes up later, costs nothing here. A source is built once per directory and only read afterwards.
func quotaAccounts(c *core.Core, home, hostID string) (func() []quota.Source, func(string) string) {
	var mu sync.Mutex
	built := map[string]quota.Source{} // "provider:dir"
	lookup := func() accountDirs {
		svc, _ := c.Registry.Get(accounts.EnvKey)
		a, _ := svc.(accountDirs)
		return a
	}
	sources := func() []quota.Source {
		a := lookup()
		if a == nil {
			return nil
		}
		mu.Lock()
		defer mu.Unlock()
		next := map[string]quota.Source{}
		var out []quota.Source
		for _, p := range []string{"claude", "codex"} {
			for _, dir := range a.Dirs(p) {
				k := p + ":" + dir
				s := built[k]
				if s == nil {
					if p == "claude" {
						s = quota.NewClaude(home, dir, hostID, hostcred.RunSecurity)
					} else {
						s = quota.NewCodex(dir, hostID)
					}
				}
				next[k] = s
				out = append(out, s)
			}
		}
		built = next
		return out
	}
	selected := func(provider string) string {
		a := lookup()
		if a == nil {
			return ""
		}
		list, err := a.List()
		if err != nil {
			return ""
		}
		for _, acc := range list {
			if acc.Provider == provider && acc.Selected && acc.ID != "default" {
				return acc.Dir
			}
		}
		return ""
	}
	return sources, selected
}
