// Package slashcmds knows which slash commands the input box may send and asks Claude Code for its list (deck slash commands spec).
// It imports nothing of the daemon's modules: internal/peers imports it.
package slashcmds

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Where is the kind of conversation a command would be sent into.
type Where int

const (
	Terminal Where = iota
	Worker
)

type Command struct {
	Name        string
	Aliases     []string
	Hint        string
	Description string
	Builtin     bool
}

// A command name runs from "/" to the first white space; only [A-Za-z0-9_:-] (or nothing) makes one, so a file path is a
// message. Measured on Claude Code 2.1.358: a newline ends the name too, and a lone "/" runs the menu's first entry.
// \p{Z} because Go's \s is ASCII only.
var nameRe = regexp.MustCompile(`^/([\w:-]*)(?:[\s\p{Z}]|$)`)

// Whether the CLI skips leading white space was not measured, so it is skipped here: the stricter reading.
func leading(r rune) bool { return unicode.IsSpace(r) || r == 0x200C || r == 0x200D }

// Name reports whether text is a slash command (ok) and its name, "" for a lone "/".
func Name(text string) (name string, ok bool) {
	m := nameRe.FindStringSubmatch(strings.TrimLeftFunc(text, leading))
	if m == nil {
		return "", false
	}
	return m[1], true
}

// PersonOnly reports a command that takes effect as the person's own act, which the send route (reachable by agents) must
// never type. Invisible characters are removed first and Name is not required to succeed, so they cannot smuggle one past.
func PersonOnly(text string) bool {
	text = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, text)
	word, ok := strings.CutPrefix(strings.TrimLeftFunc(text, unicode.IsSpace), "/")
	if !ok {
		return false
	}
	if i := strings.IndexFunc(word, unicode.IsSpace); i >= 0 {
		word = word[:i]
	}
	word = word[strings.LastIndex(word, ":")+1:]
	return slices.ContainsFunc([]string{"team", "lead", "relay"}, func(n string) bool { return strings.EqualFold(n, word) })
}

// Built-in commands pass only when listed: one the CLI adds later stays blocked until it has been measured.
var builtins = map[Where][]string{
	Terminal: {"clear", "context", "compact"},
	Worker:   {"context", "mcp"},
}

// Allowed is the part of the CLI's list that may be sent, in its order. Aliases stay for searching only.
func Allowed(cmds []Command, where Where) []Command {
	// every name of a blocked built-in: which one the CLI runs when a custom command has the same name was not measured
	// model and effort have their own control, whatever the list says
	blocked := map[string]bool{"model": true, "effort": true}
	for _, c := range cmds {
		if c.Builtin && !slices.Contains(builtins[where], c.Name) {
			blocked[c.Name] = true
			for _, a := range c.Aliases {
				blocked[a] = true
			}
		}
	}
	var out []Command
	for _, c := range cmds {
		name, _ := Name("/" + c.Name)
		if name == "" || name != c.Name || blocked[c.Name] || PersonOnly("/"+c.Name) {
			continue
		}
		c.Aliases = slices.DeleteFunc(slices.Clone(c.Aliases), func(a string) bool { return PersonOnly("/" + a) })
		out = append(out, c)
	}
	return out
}
