package git

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestClean(t *testing.T) {
	cases := []struct {
		name         string
		in           string
		bytes, lines int
		want         string
		cut          bool
	}{
		{"plain", "hello", 100, 1, "hello", false},
		{"ansi colour", "\x1b[31mred\x1b[0m ok", 100, 1, "red ok", false},
		{"osc with bel", "a\x1b]0;title\x07b", 100, 1, "ab", false},
		{"osc with st", "a\x1b]8;;http://x\x1b\\b", 100, 1, "ab", false},
		{"bracketed paste end", "x\x1b[201~y", 100, 1, "xy", false},
		{"lone esc", "x\x1by", 100, 1, "xy", false},
		{"nul and bell and del", "a\x00b\x07c\x7fd", 100, 1, "abcd", false},
		{"c1", "a\u0085b\u009bc", 100, 1, "abc", false},
		{"bad utf8", "a\xffb", 100, 1, "a\ufffdb", false},
		{"tab", "a\tb", 100, 1, "a b", false},
		{"bidi override and zero width: what is shown must be what is read", "a\u202egnp.exe\u202c\u200bb\ufeff\u2066c\u2069", 100, 1, "agnp.exeb" + "c", false},
		{"direction marks", "a\u200eb\u200fc\u061cd\u2060e", 100, 1, "abcde", false},
		{"the joiners stay: emoji sequences and several scripts need them", "\U0001F468\u200d\U0001F469 \u0645\u06cc\u200c\u062e", 100, 1, "\U0001F468\u200d\U0001F469 \u0645\u06cc\u200c\u062e", false},
		{"every other format character: invisible operators, soft hyphen, musical controls", "a\u2061b\u2064c\u00add\U0001D173e", 100, 1, "abcde", false},
		{"tag characters: invisible, and ASCII to a model", "ok\U000E0001\U000E0069\U000E0067\U000E007F", 100, 1, "ok", false},
		{"line and paragraph separators are newlines", "a\u2028b\u2029c", 100, 5, "a\nb\nc", false},
		{"line separators count against the line limit", "1\u20282\u20293", 100, 2, "1\n2", true},
		{"a line separator in a one-line field", "a\u2028b", 100, 1, "ab", false},
		{"newline in a one-line field", "a\nb\r\nc", 100, 1, "abc", false},
		{"crlf in a multi-line field", "a\r\nb\rc", 100, 5, "a\nbc", false},
		{"line limit", "1\n2\n3\n4", 100, 2, "1\n2", true},
		{"bytes limit on a rune boundary", "ééé", 5, 1, "éé", true},
		{"three byte rune", "世世世", 7, 1, "世世", true},
		{"exactly the limit", "世世", 6, 1, "世世", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, cut := clean(c.in, c.bytes, c.lines)
			assert.Equal(t, c.want, got)
			assert.Equal(t, c.cut, cut)
		})
	}
}

func TestCleanURL(t *testing.T) {
	long := "https://github.com/" + strings.Repeat("a", 300)
	for in, want := range map[string]string{
		"https://github.com/o/r/pull/1": "https://github.com/o/r/pull/1",
		"http://github.com/o/r":         "",
		"https://u:FAKE@github.com/o":   "",
		"https://FAKE@github.com/o":     "",
		"https:///u:FAKE@github.com/o":  "", // no host to Go, one with credentials to a browser
		"https:/\\u:FAKE@github.com/o":  "",
		"javascript:alert(1)":           "",
		"https://x/\x1b[201~y":          "",
		"https://x/\x00":                "",
		"https://x/a b\tc":              "",
		"https://x/\xff":                "",
		"https://x/a\nb":                "",
		long:                            "",
		"":                              "",
	} {
		assert.Equal(t, want, cleanURL(in), in)
	}
}
