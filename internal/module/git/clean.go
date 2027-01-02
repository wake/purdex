package git

import (
	"net/url"
	"regexp"
	"strings"
	"unicode"
)

const maxURL = 300

// escapes: CSI (ESC [ ... final byte, which covers the bracketed-paste end ESC [ 201 ~) and OSC (ESC ] ... BEL or ST).
var escapes = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)

// hidden: every format character (bidi controls, direction marks, zero-width space, BOM, invisible operators, and the tag
// block, which is plain ASCII to a model) but the two joiners, which emoji sequences and several scripts need. It covers what a
// prompt loses before it is sent (conversation/submit.go hidden), so the preview is what goes out.
func hidden(r rune) bool { return unicode.Is(unicode.Cf, r) && r != 0x200C && r != 0x200D }

// clean makes text from gh safe to paste into a terminal and the same to the eye as to whoever reads its bytes: valid UTF-8, no
// escape sequences, no control or hidden characters (Tab becomes a space, \r\n and the Unicode line separators a newline).
// maxLines 1 is a single-line field: newlines go too. The cut is on a character boundary; cut says it happened.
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
		case unicode.IsControl(r), hidden(r):
			continue
		}
		if b.Len()+len(string(r)) > maxBytes {
			return b.String(), true
		}
		b.WriteRune(r)
	}
	return b.String(), false
}

// cleanURL keeps a link only when it is https, short, clean as it came, and without credentials; anything else is "".
func cleanURL(s string) string {
	if c, cut := clean(s, maxURL, 1); cut || c != s || !strings.HasPrefix(s, "https://") {
		return ""
	}
	if u, err := url.Parse(s); err != nil || u.User != nil || u.Hostname() == "" { // a browser reads a host out of https:///
		return ""
	}
	return s
}
