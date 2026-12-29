package conversation

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxQueryRunes = 256
	snippetBefore = 40
	snippetAfter  = 100
)

// validQuery trims q and checks its length: at least 1 rune when it holds a CJK character, else 2 (the rule of
// spa/src/lib/nex/transcript-search.ts). code is "" when q may be searched, else the error code.
func validQuery(q string) (trimmed, code string) {
	q = strings.TrimSpace(q)
	minRunes := 2
	// ー and ｰ are Script=Common, so they are named on their own.
	if strings.IndexFunc(q, func(r rune) bool {
		return r == 'ー' || r == 'ｰ' || unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Bopomofo)
	}) >= 0 {
		minRunes = 1
	}
	switch n := utf8.RuneCountInString(q); {
	case n < minRunes:
		return q, "query_too_short"
	case n > maxQueryRunes:
		return q, "query_too_long"
	}
	return q, ""
}

// matcher finds q literally, ignoring case (Unicode simple folding).
func matcher(q string) *regexp.Regexp { return regexp.MustCompile("(?i)" + regexp.QuoteMeta(q)) }

// snippet is the match text[start:end] with up to snippetBefore runes before and snippetAfter after it, whitespace runs
// collapsed to one space, with … where text was cut.
func snippet(text string, start, end int) string {
	from, to := start, end
	for n := 0; n < snippetBefore && from > 0; n++ {
		_, size := utf8.DecodeLastRuneInString(text[:from])
		from -= size
	}
	for n := 0; n < snippetAfter && to < len(text); n++ {
		_, size := utf8.DecodeRuneInString(text[to:])
		to += size
	}
	s := strings.Join(strings.Fields(text[from:to]), " ")
	if from > 0 {
		s = "…" + s
	}
	if to < len(text) {
		s += "…"
	}
	return s
}
