package archguard

import (
	"reflect"
	"strings"
	"testing"
)

var testRule = rule{
	name:   "file-lines",
	unit:   "行",
	advice: "把新增的部分放到別的檔",
	limit: func(key string) int {
		switch {
		case strings.HasSuffix(key, ".go"):
			return 800
		case strings.HasSuffix(key, ".ts"):
			return 500
		}
		return 0
	},
	floor: 800,
}

func mustParse(t *testing.T, s string) []entry {
	t.Helper()
	e, err := parseBaseline([]byte(s))
	if err != nil {
		t.Fatalf("parseBaseline(%q): %v", s, err)
	}
	return e
}

func TestParseBaseline(t *testing.T) {
	good := []struct {
		in   string
		want []entry
	}{
		{"", nil},
		{"a b.go\t900\nc.go\t870\t#1 原因\n", []entry{{"a b.go", 900, ""}, {"c.go", 870, "#1 原因"}}},
		{"a.go\t900", []entry{{"a.go", 900, ""}}},
		{"a.go\t900\t \n", []entry{{"a.go", 900, ""}}},
	}
	for _, c := range good {
		if got := mustParse(t, c.in); !reflect.DeepEqual(got, c.want) {
			t.Errorf("parseBaseline(%q) = %v, want %v", c.in, got, c.want)
		}
	}

	bad := []struct {
		in   string
		want []string
	}{
		{"a.go\t900\r\n", []string{"第 1 行", "CRLF"}},
		{"a.go\t900\n\n", []string{"第 2 行"}},
		{"\n", []string{"第 1 行"}},
		{"a.go\n", []string{"第 1 行"}},
		{"a.go\t900\tx\ty\n", []string{"第 1 行"}},
		{"\t900\n", []string{"第 1 行"}},
		{"a.go\tx\n", []string{"第 1 行"}},
		{"a.go\t-1\n", []string{"第 1 行"}},
		{"a.go\t0\n", []string{"第 1 行"}},
		{"a.go\t+5\n", []string{"第 1 行"}},
		{"a.go\t007\n", []string{"第 1 行"}},
		{"b.go\t900\na.go\t900\n", []string{"第 2 行", "排序"}},
		{"a.go\t900\na.go\t900\n", []string{"第 2 行", "重複"}},
	}
	for _, c := range bad {
		_, err := parseBaseline([]byte(c.in))
		if err == nil {
			t.Errorf("parseBaseline(%q): no error", c.in)
			continue
		}
		for _, w := range c.want {
			if !strings.Contains(err.Error(), w) {
				t.Errorf("parseBaseline(%q) error %q lacks %q", c.in, err, w)
			}
		}
	}

	got, err := parseBaseline([]byte("a.go\t900\nbroken\nc.go\t870\n"))
	if err == nil || !reflect.DeepEqual(got, []entry{{"a.go", 900, ""}, {"c.go", 870, ""}}) {
		t.Errorf("broken middle line: %v, %v", got, err)
	}
	got, _ = parseBaseline([]byte("a.go\t900\t#1\na.go\t850\t#2\na.go\t870\t#3\n"))
	if !reflect.DeepEqual(got, []entry{{"a.go", 850, "#2"}}) {
		t.Errorf("duplicate keeps the lower cap with its own reason: %v", got)
	}
}

func TestFormatBaselineRoundTrip(t *testing.T) {
	in := []entry{{"c.go", 870, "#1 原因"}, {"a b.go", 900, ""}, {"b.go", 801, ""}}
	out := formatBaseline(in)
	want := "a b.go\t900\nb.go\t801\nc.go\t870\t#1 原因\n"
	if string(out) != want {
		t.Fatalf("formatBaseline = %q, want %q", out, want)
	}
	if got := formatBaseline(mustParse(t, string(out))); string(got) != want {
		t.Errorf("round trip = %q", got)
	}
	if got := formatBaseline(nil); len(got) != 0 {
		t.Errorf("empty list = %q", got)
	}
}

func checkShort(t *testing.T, msgs []string) {
	t.Helper()
	for _, m := range msgs {
		if n := strings.Count(m, "\n") + 1; n > 3 {
			t.Errorf("%d lines, want at most 3: %q", n, m)
		}
	}
}

func TestOverCap(t *testing.T) {
	cases := []struct {
		base   string
		counts map[string]int
		want   []string // nil: green
	}{
		{"a.go\t870\n", map[string]int{"a.go": 870}, nil},
		{"a.go\t870\n", map[string]int{"a.go": 878}, []string{"a.go", "878", "870", "多 8 行"}},
		{"", map[string]int{"new.ts": 500}, nil},
		{"new.ts\t450\n", map[string]int{"new.ts": 490}, nil},
		{"", map[string]int{"new.ts": 501}, []string{"new.ts\t501\t"}},
		{"gone.go\t900\n", map[string]int{}, nil},
	}
	for _, c := range cases {
		got := overCap(testRule, mustParse(t, c.base), c.counts)
		checkShort(t, got)
		if c.want == nil {
			if len(got) != 0 {
				t.Errorf("%q %v: red %q", c.base, c.counts, got)
			}
			continue
		}
		if len(got) != 1 {
			t.Errorf("%q %v: %d messages %q", c.base, c.counts, len(got), got)
			continue
		}
		for _, w := range c.want {
			if !strings.Contains(got[0], w) {
				t.Errorf("message %q lacks %q", got[0], w)
			}
		}
	}
}

func TestTighten(t *testing.T) {
	cases := []struct {
		old, want string
		counts    map[string]int
	}{
		{"a.go\t900\n", "a.go\t850\n", map[string]int{"a.go": 850}},
		{"a.go\t900\n", "", map[string]int{"a.go": 800}},
		{"a.go\t900\n", "a.go\t900\n", map[string]int{"a.go": 950}},
		{"a.ts\t900\n", "a.ts\t800\n", map[string]int{"a.ts": 600}},
		{"a.ts\t800\n", "a.ts\t800\n", map[string]int{"a.ts": 700}},
		{"a.ts\t700\t理由\n", "a.ts\t700\t理由\n", map[string]int{"a.ts": 650}},
		{"a.go\t900\t理由\n", "a.go\t850\t理由\n", map[string]int{"a.go": 850}},
		{"gone.go\t900\n", "", map[string]int{}},
		{"", "", map[string]int{"a.go": 900}},
	}
	for _, c := range cases {
		got := tighten(testRule, mustParse(t, c.old), c.counts)
		if string(formatBaseline(got)) != c.want {
			t.Errorf("tighten(%q, %v) = %q, want %q", c.old, c.counts, formatBaseline(got), c.want)
		}
		if again := tighten(testRule, got, c.counts); string(formatBaseline(again)) != c.want {
			t.Errorf("tighten twice(%q) = %q", c.old, formatBaseline(again))
		}
	}
}

func TestGenerate(t *testing.T) {
	got := generate(testRule, map[string]int{"a.go": 801, "b.go": 800, "c.ts": 501, "d.ts": 900})
	want := "a.go\t801\nc.ts\t800\nd.ts\t900\n"
	if string(formatBaseline(got)) != want {
		t.Errorf("generate = %q, want %q", formatBaseline(got), want)
	}
}

func TestLoosened(t *testing.T) {
	cases := []struct {
		base, head string
		counts     map[string]int
		red        []string // substrings, one per red message
		notes      []string // substrings, one per note
	}{
		{"a.go\t870\n", "a.go\t878\n", map[string]int{"a.go": 878}, []string{"從 870 放寬到 878（實況 878）"}, nil},
		{"a.go\t870\n", "a.go\t878\t#1 原因\n", map[string]int{"a.go": 878}, nil, []string{"#1 原因"}},
		{"a.go\t870\n", "a.go\t878\t#1 原因\n", map[string]int{"a.go": 860}, nil, []string{"a.go：上限 878（原本 870），實況 860，高 18；理由：#1 原因"}},
		{"a.go\t870\t#1 原因\n", "a.go\t878\t#1 原因\n", map[string]int{"a.go": 878}, []string{"一字不差"}, nil},
		{"a.go\t870\t#1 原因\n", "a.go\t878\t#1 原因；#2 再加\n", map[string]int{"a.go": 878}, nil, []string{"#2 再加"}},
		{"", "n.ts\t510\n", map[string]int{"n.ts": 510}, []string{"n.ts"}, nil},
		{"n.ts\t450\n", "", map[string]int{"n.ts": 450}, nil, nil},
		{"a.go\t870\t#1 原因\n", "a.go\t870\t#1 原因\nb.go\t900\t#2 原因\n", map[string]int{"a.go": 870, "b.go": 900}, nil, []string{"b.go"}},
		{"", "n.ts\t500\n", map[string]int{"n.ts": 500}, nil, nil},
		{"a.go\t870\n", "a.go\t850\n", map[string]int{"a.go": 850}, nil, nil},
		{"a.go\t870\n", "", map[string]int{"a.go": 850}, nil, nil},
	}
	for _, c := range cases {
		red, notes := loosened(testRule, mustParse(t, c.base), mustParse(t, c.head), c.counts)
		checkShort(t, red)
		for _, got := range []struct {
			kind       string
			msgs, want []string
		}{{"red", red, c.red}, {"notes", notes, c.notes}} {
			if len(got.msgs) != len(got.want) {
				t.Errorf("%q -> %q: %s = %q, want %d", c.base, c.head, got.kind, got.msgs, len(got.want))
				continue
			}
			for i, w := range got.want {
				if !strings.Contains(got.msgs[i], w) {
					t.Errorf("%q -> %q: %s %q lacks %q", c.base, c.head, got.kind, got.msgs[i], w)
				}
			}
		}
	}
}
