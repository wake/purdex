package slashcmds

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func TestNameSharedCases(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/slash/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Case, Text, Name string
		Slash            bool
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 30 {
		t.Fatalf("fixture has %d cases", len(cases))
	}
	for _, c := range cases {
		if name, ok := Name(c.Text); name != c.Name || ok != c.Slash {
			t.Errorf("%s: Name(%q) = %q %v, want %q %v", c.Case, c.Text, name, ok, c.Name, c.Slash)
		}
	}
}

func TestPersonOnly(t *testing.T) {
	for _, s := range []string{
		"/team", "/lead", "/relay now", "/team spawn x", "/purdex:lead", "/a:b:relay", "/TEAM", "/Relay", "  /team", "\u3000/lead",
		"\u200d/team", "\u200c \u200d/team", "\u200b/team", "\ufeff/team", "/te\u200bam", "/\u200dteam", "/team\u200c", "/purdex:te\u200cam", "/team\nnow",
	} {
		if !PersonOnly(s) {
			t.Errorf("PersonOnly(%q) = false", s)
		}
	}
	for _, s := range []string{
		"team meeting", "lead", "relay", "say /team", "/teams", "/team-up", "/team:list", "/", "/ team", "/compact team", "hi\n/team", "", "!team",
	} {
		if PersonOnly(s) {
			t.Errorf("PersonOnly(%q) = true", s)
		}
	}
}

func TestAllowed(t *testing.T) {
	cmds := []Command{
		{Name: "clear", Builtin: true, Aliases: []string{"reset", "new"}},
		{Name: "context", Builtin: true},
		{Name: "compact", Builtin: true, Hint: "[notes]", Description: "d"},
		{Name: "mcp", Builtin: true},
		{Name: "cost", Builtin: true, Aliases: []string{"usage"}},
		{Name: "brand-new-builtin", Builtin: true},
		{Name: "review", Aliases: []string{"rv", "lead", "purdex:TEAM"}},
		{Name: "purdex:pdx-team"},
		{Name: "team"},
		{Name: "x:relay"},
		{Name: "Lead"},
		{Name: "has space"},
		{Name: " lead-space"},
		{Name: "a.b"},
		{Name: "usage"}, // another name of the blocked cost
		{Name: "cost"},
		{Name: "model"}, // the built-in is not in this list
		{Name: "effort"},
		{Name: ""},
	}
	names := func(w Where) (out []string) {
		for _, c := range Allowed(cmds, w) {
			out = append(out, c.Name)
		}
		return out
	}
	if got, want := names(Terminal), []string{"clear", "context", "compact", "review", "purdex:pdx-team"}; !reflect.DeepEqual(got, want) {
		t.Errorf("terminal = %q, want %q", got, want)
	}
	if got, want := names(Worker), []string{"context", "mcp", "review", "purdex:pdx-team"}; !reflect.DeepEqual(got, want) {
		t.Errorf("worker = %q, want %q", got, want)
	}
	all := Allowed(cmds, Terminal)
	if len(all) != 5 {
		t.Fatalf("len = %d", len(all))
	}
	if !reflect.DeepEqual(all[0].Aliases, []string{"reset", "new"}) || !reflect.DeepEqual(all[3].Aliases, []string{"rv"}) {
		t.Errorf("aliases = %q %q", all[0].Aliases, all[3].Aliases)
	}
	if all[2].Hint != "[notes]" || all[2].Description != "d" {
		t.Errorf("fields lost: %+v", all[2])
	}
	if !reflect.DeepEqual(cmds[6].Aliases, []string{"rv", "lead", "purdex:TEAM"}) {
		t.Errorf("the input's aliases were changed: %q", cmds[6].Aliases)
	}
}
