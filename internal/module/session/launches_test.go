package session

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLaunchLineFor(t *testing.T) {
	const tpl = "claude --resume {id}"
	cases := []struct {
		name                          string
		kind, sid, model, effort, tpl string
		want                          string
	}{
		{"fresh", "fresh", "", "", "", tpl, "claude"},
		{"continue", "continue", "", "", "", tpl, "claude --continue"},
		{"resume with template", "resume", "abc-123_X", "", "", tpl, "claude --resume abc-123_X"},
		{"resume without template", "resume", "abc-123_X", "", "", "", "claude --resume 'abc-123_X'"},
		{"model with 1m suffix", "fresh", "", "opus[1m]", "", tpl, "claude --model 'opus[1m]'"},
		{"model and effort", "continue", "", "sonnet", "high", tpl, "claude --continue --model 'sonnet' --effort 'high'"},
		{"resume model effort", "resume", "s1", "opus", "max", tpl, "claude --resume s1 --model 'opus' --effort 'max'"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := launchLineFor(c.kind, c.sid, c.model, c.effort, c.tpl)
			require.NoError(t, err)
			assert.Equal(t, c.want, got)
		})
	}
}

func TestLaunchLineFor_RejectsUnvalidatedValues(t *testing.T) {
	cases := []struct{ name, kind, sid, model, effort, tpl string }{
		{"bad model", "fresh", "", "opus; rm -rf /", "", ""},
		{"model with quote", "fresh", "", "o'pus", "", ""},
		{"bad effort", "fresh", "", "", "extreme", ""},
		{"effort wrong case", "fresh", "", "", "High", ""},
		{"resume id with space", "resume", "a b", "", "", ""},
		{"resume id with shell", "resume", "a;b", "", "", "claude --resume {id}"},
		{"resume without id", "resume", "", "", "", ""},
		{"unknown kind", "bogus", "", "", "", ""},
		{"empty template line", "resume", "s1", "", "", "   "},
		{"template without the id", "resume", "s1", "", "", "claude --continue"}, // it would start a conversation nobody asked for
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := launchLineFor(c.kind, c.sid, c.model, c.effort, c.tpl)
			assert.Error(t, err)
			assert.Empty(t, got)
		})
	}
}

func TestLaunchParamsHash(t *testing.T) {
	base := launchesRequest{ID: "i1", Cwd: "/a", Kind: "resume", SessionID: "s", Model: "m", Effort: "low", Title: "t"}
	h := launchParamsHash(base)
	assert.Equal(t, h, launchParamsHash(base))
	other := base
	other.ID = "i2"
	assert.Equal(t, h, launchParamsHash(other), "the id is not part of the hash")
	for name, mut := range map[string]func(r *launchesRequest){
		"cwd": func(r *launchesRequest) { r.Cwd = "/b" }, "kind": func(r *launchesRequest) { r.Kind = "fresh" },
		"session_id": func(r *launchesRequest) { r.SessionID = "s2" }, "model": func(r *launchesRequest) { r.Model = "n" },
		"effort": func(r *launchesRequest) { r.Effort = "high" }, "title": func(r *launchesRequest) { r.Title = "u" },
	} {
		r := base
		mut(&r)
		assert.NotEqual(t, h, launchParamsHash(r), name)
	}
	// field boundaries are not ambiguous
	a := launchesRequest{Cwd: "/a", Kind: "b"}
	b := launchesRequest{Cwd: "/ab", Kind: ""}
	assert.NotEqual(t, launchParamsHash(a), launchParamsHash(b))
}
