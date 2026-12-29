package archguard

import (
	"bytes"
	"errors"
	"slices"
	"strings"
)

// Words after which a '/' starts a regular expression.
var tsKeywords = strings.Fields("return typeof case in of delete void throw new instanceof do else yield await")

// codeOnly blanks comments, strings, regular expressions and template text, keeping every newline and the length.
// It fails when a template or a block comment never ends.
func codeOnly(src []byte) ([]byte, error) {
	out := slices.Clone(src)
	var depth []int // braces open inside each ${ }
	tmpl := false
	for i := 0; i < len(src); i++ {
		c, rest := src[i], src[i:]
		n, value := 0, false // bytes to blank, and whether they were a value
		switch {
		case tmpl && c == '`':
			tmpl, n, value = false, 1, true
		case tmpl && bytes.HasPrefix(rest, []byte("${")):
			tmpl = false
			depth = append(depth, 0)
			i++
		case tmpl && c == '\\':
			n = 2
		case tmpl:
			n = 1
		case c == '`':
			tmpl, n = true, 1
		case bytes.HasPrefix(rest, []byte("//")):
			if n = bytes.IndexByte(rest, '\n'); n < 0 {
				n = len(rest)
			}
		case bytes.HasPrefix(rest, []byte("/*")):
			end := bytes.Index(rest[2:], []byte("*/"))
			if end < 0 {
				return nil, errors.New("區塊註解沒收尾")
			}
			n = end + 4
		case c == '"' || c == '\'':
			n, value = stringLen(rest), true
		case c == '/':
			n = regexpLen(out[:i], rest)
			value = n > 0
		case c == '{' && len(depth) > 0:
			depth[len(depth)-1]++
		case c == '}' && len(depth) > 0:
			if depth[len(depth)-1] == 0 {
				depth, tmpl = depth[:len(depth)-1], true
			} else {
				depth[len(depth)-1]--
			}
		}
		if n == 0 {
			continue
		}
		n = min(n, len(rest))
		for j := i; j < i+n; j++ {
			if out[j] != '\n' {
				out[j] = ' '
			}
		}
		i += n - 1
		// The quote left behind makes a following '/' read as division.
		if value && out[i] != '\n' {
			out[i] = '"'
		}
	}
	if tmpl || len(depth) > 0 {
		return nil, errors.New("樣板字串沒收尾")
	}
	return out, nil
}

// stringLen is the length of the string at the start of s; it ends with its line at the latest.
func stringLen(s []byte) int {
	n := 1
	for ; n < len(s) && s[n] != '\n'; n++ {
		if s[n] == '\\' {
			n++
		} else if s[n] == s[0] {
			return n + 1
		}
	}
	return n
}

// regexpLen is the length of the regular expression at the start of s, or 0 when that '/' is a division.
func regexpLen(before, s []byte) int {
	// The marks of n! leave a value; the '!' of a && !/x/ has a space, an operator or a keyword before it.
	if endsValue(bytes.TrimRight(bytes.TrimSpace(before), "!")) {
		return 0
	}
	class := false
	for i := 1; i < len(s) && s[i] != '\n'; i++ {
		switch c := s[i]; {
		case c == '\\' && i+1 < len(s) && s[i+1] != '\n':
			i++
		case c == '[':
			class = true
		case c == ']':
			class = false
		case c == '/' && !class:
			return i + 1
		}
	}
	return 0
}

// endsValue reports whether a '/' after b divides.
func endsValue(b []byte) bool {
	if word := lastWord(b); word != "" {
		return !slices.Contains(tsKeywords, word) || bytes.HasSuffix(b[:len(b)-len(word)], []byte(".")) // obj.in
	}
	if len(b) == 0 || bytes.HasSuffix(b, []byte("=>")) {
		return false
	}
	return bytes.HasSuffix(b, []byte("++")) || bytes.HasSuffix(b, []byte("--")) ||
		!strings.ContainsRune("(,=:[!&|?{;+-*%~^ \t\r\n", rune(b[len(b)-1]))
}

// isWord counts every non-ASCII byte as part of an identifier.
func isWord(c byte) bool {
	return c == '_' || c == '$' || c >= 0x80 || c >= '0' && c <= '9' || c|0x20 >= 'a' && c|0x20 <= 'z'
}

func lastWord(b []byte) string {
	i := len(b)
	for i > 0 && isWord(b[i-1]) {
		i--
	}
	return string(b[i:])
}
