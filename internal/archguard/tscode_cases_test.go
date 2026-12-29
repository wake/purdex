package archguard

import (
	"bytes"
	"strings"
	"testing"
)

// Each input marks what must stay with HIT and what must go with MISS.
func TestCodeOnly(t *testing.T) {
	for name, inputs := range map[string][]string{
		"comments":                {"a // MISS\nHIT /* MISS\nMISS */ HIT"},
		"comment marks in string": {`f("// MISS", '/* MISS', HIT)`},
		"escaped quote":           {`f('MISS\'MISS', "\\", HIT)`},
		"quotes in regexp":        {"s.replace(/['\"`]MISS/g, HIT)\nHIT"},
		"slashes in regexp":       {`x = /https?:\/\/[//]MISS/.test(HIT)`},
		"regexp starts with >":    {`s.replace(/>'MISS/g, HIT)`},
		"regexp after word":       {`return /'MISS/.test(HIT)`, `(s) => /'MISS/.test(HIT)`},
		"division": {`a / HIT / b`, `f(x) / HIT / 2`, `x = "MISS" / HIT / 2`,
			"x = `MISS` / HIT / 2", `x = /MISS/ / HIT / 2`,
			`n! / HIT / 2`, `f(x)! / HIT / 2`, `i++ / HIT / 2`, `i-- / HIT / 2`, `n!! / HIT / 2`, `obj.await / HIT / 2`, `obj.in! / HIT / 2`},
		"regexp after not":      {`if (!/'MISS/.test(HIT)) HIT`, `a && !/'MISS/.test(HIT)`, `return!/'MISS/.test(HIT)`, `!/'MISS/.test(HIT)`, `!!/'MISS/.test(HIT)`},
		"regexp ends with line": {"a = /\\\nHIT/"},
		"string continuation":   {"'MISS\\\nMISS'; HIT", "'MISS\\\n\nHIT"},
		"JSX tags":              {`<b>x</b>; HIT; <br />; HIT; </i>`},
		"JSX apostrophe":        {"<p>don't MISS</p>\nHIT"},
		"template":              {"`MISS ${HIT} MISS` HIT"},
		"nested template":       {"`MISS ${f({a: `MISS ${HIT} MISS`}, HIT)} MISS` HIT"},
		"escape in template":    {"`MISS \\` \\${MISS}` HIT"},
		"comment at end":        {"HIT // MISS"},
	} {
		for _, in := range inputs {
			out, err := codeOnly([]byte(in))
			if err != nil || len(out) != len(in) || strings.Count(string(out), "HIT") != strings.Count(in, "HIT") ||
				bytes.Contains(out, []byte("MISS")) || !sameNewlines(in, out) {
				t.Errorf("%s: codeOnly(%q) = %q, %v", name, in, out, err)
			}
		}
	}
}

func sameNewlines(in string, out []byte) bool {
	for i := range min(len(in), len(out)) {
		if (in[i] == '\n') != (out[i] == '\n') {
			return false
		}
	}
	return true
}

func TestCodeOnlyUnterminated(t *testing.T) {
	for _, in := range []string{"`abc", "`${a", "/* abc", "`abc\\"} {
		if out, err := codeOnly([]byte(in)); err == nil {
			t.Errorf("codeOnly(%q) = %q, want an error", in, out)
		}
	}
	for _, in := range []string{`'abc\`, `x = /abc\`} {
		if out, err := codeOnly([]byte(in)); err != nil || len(out) != len(in) {
			t.Errorf("codeOnly(%q) = %q, %v", in, out, err)
		}
	}
}
