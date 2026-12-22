package git

import (
	"regexp"
	"strings"
	"unicode"
)

const maxURL = 300

// escapes: CSI (ESC [ ... final byte, which covers the bracketed-paste end ESC [ 201 ~) and OSC (ESC ] ... BEL or ST).
var escapes = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)

// clean makes text from gh safe to paste into a terminal and the same to the eye as to whoever reads its bytes: valid UTF-8, no
// escape sequences, no control or format characters (bidi overrides, zero-width ones; Tab becomes a space, \r\n and the Unicode
// line separators a newline). maxLines 1 is a single-line field: newlines go too. The cut is on a character boundary; cut says it happened.
func clean(s string, maxBytes, maxLines int) (out string, cut bool) {
	s = escapes.ReplaceAllString(strings.ToValidUTF8(s, "\ufffd"), "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	var b strings.Builder
	lines := 1
	for _, r := range s {
		if r == '\u2028' || r == '\u2029' {
			r = '\n'
		}
		switch {
		case r == '\t':
			r = ' '
		case r == '\n':
			if maxLines == 1 {
				continue
			}
			if lines == maxLines {
				return b.String(), true
			}
			lines++
		case unicode.IsControl(r), unicode.Is(unicode.Cf, r):
			continue
		}
		if b.Len()+len(string(r)) > maxBytes {
			return b.String(), true
		}
		b.WriteRune(r)
	}
	return b.String(), false
}

// cleanURL keeps a link only when it is https, short, and clean as it came; anything else is "".
func cleanURL(s string) string {
	if c, cut := clean(s, maxURL, 1); !cut && c == s && strings.HasPrefix(s, "https://") {
		return s
	}
	return ""
}
