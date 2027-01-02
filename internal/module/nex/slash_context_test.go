package nex

import (
	"context"
	"errors"
	"testing"

	"github.com/wake/purdex/internal/convfeed"
	"lab.protype.tw/wake/nexen/store"
)

func TestSlashContext(t *testing.T) {
	boom := errors.New("store closed")
	row := func(provider, profile string) getResult {
		return getResult{exec: store.Execution{ID: "E1", Provider: provider, Cwd: "/w", EffectiveProfile: profile}}
	}
	for _, c := range []struct {
		name string
		res  getResult
		want convfeed.SlashContext
		ok   bool
		err  error
	}{
		{"handoff inherits the settings", row("claude", "handoff"), convfeed.SlashContext{Cwd: "/w", InheritsSettings: true}, true, nil},
		{"standard does not", row("claude", "standard"), convfeed.SlashContext{Cwd: "/w"}, true, nil},
		{"confined", row("claude", "confined"), convfeed.SlashContext{Cwd: "/w", Confined: true}, true, nil},
		{"unknown profile", row("claude", "nope"), convfeed.SlashContext{}, false, nil},
		{"rejected: its directory was never admitted", getResult{exec: store.Execution{ID: "E1", Provider: "claude", Cwd: "/w", EffectiveProfile: "standard", State: store.StateRejected}}, convfeed.SlashContext{}, false, nil},
		{"another provider", row("codex", "standard"), convfeed.SlashContext{}, false, nil},
		{"no such execution", getResult{err: store.ErrNotFound}, convfeed.SlashContext{}, false, nil},
		{"store error", getResult{err: boom}, convfeed.SlashContext{}, false, boom},
	} {
		t.Run(c.name, func(t *testing.T) {
			env := newHandoffEnv(t)
			fakeStore(env).results = []getResult{c.res}
			got, ok, err := env.m.SlashContext(context.Background(), "E1")
			if got != c.want || ok != c.ok || !errors.Is(err, c.err) {
				t.Errorf("SlashContext = %+v %v %v", got, ok, err)
			}
		})
	}
}
