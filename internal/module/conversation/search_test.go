package conversation

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSearch_SharedMatchTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/search-match-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Q, Text      string
		Valid, Match bool
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("%d cases, err %v", len(cases), err)
	}
	for _, c := range cases {
		q, code := validQuery(c.Q)
		if (code == "") != c.Valid {
			t.Errorf("validQuery(%q) code %q, want valid=%v", c.Q, code, c.Valid)
			continue
		}
		if c.Valid && matcher(q).MatchString(c.Text) != c.Match {
			t.Errorf("%q in %q: match %v, want %v", c.Q, c.Text, !c.Match, c.Match)
		}
	}
}

func TestSearch_QueryLength(t *testing.T) {
	for q, want := range map[string]string{
		strings.Repeat("字", 256):             "",
		" " + strings.Repeat("a", 256) + " ": "",
		strings.Repeat("字", 257):             "query_too_long",
		strings.Repeat("a", 257):             "query_too_long",
		"a":                                  "query_too_short",
	} {
		if _, code := validQuery(q); code != want {
			t.Errorf("%d runes: code %q, want %q", utf8.RuneCountInString(q), code, want)
		}
	}
}

func TestSearch_Snippet(t *testing.T) {
	pad := func(n int) string { return strings.Repeat("字", n) }
	for name, c := range map[string]struct{ text, q, want string }{
		"start":      {"hit" + pad(150), "hit", "hit" + pad(100) + "…"},
		"middle":     {pad(60) + "hit" + pad(150), "hit", "…" + pad(40) + "hit" + pad(100) + "…"},
		"end":        {pad(60) + "hit", "hit", "…" + pad(40) + "hit"},
		"whole":      {pad(40) + "hit" + pad(100), "hit", pad(40) + "hit" + pad(100)},
		"whitespace": {"one\n\n  two\thit\r\nthree", "hit", "one two hit three"},
		"first hit":  {"aa hit bb HIT", "hit", "aa hit bb HIT"},
		"long hit":   {pad(50) + "X" + pad(200) + "尾", "X" + pad(200), "…" + pad(40) + "X" + pad(200) + "尾"},
		"emoji":      {strings.Repeat("😀", 50) + "hit" + strings.Repeat("é", 120), "hit", "…" + strings.Repeat("😀", 40) + "hit" + strings.Repeat("é", 100) + "…"},
	} {
		loc := matcher(c.q).FindStringIndex(c.text)
		if loc == nil {
			t.Fatalf("%s: no match", name)
		}
		got := snippet(c.text, loc[0], loc[1])
		if got != c.want || !utf8.ValidString(got) {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}
