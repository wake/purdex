package cxnorm_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

func fileChanges(changes, fields string) string {
	return `{"type":"FileChange","id":"s","changes":` + changes + fields + `}`
}

func added(n int) string {
	return fmt.Sprintf(`{"type":"add","content":%q}`, strings.Repeat("x\n", n))
}

func updated(diff, move string) string {
	return fmt.Sprintf(`{"type":"update","unified_diff":%q,"move_path":%s}`, diff, move)
}

// changesOf joins "path", change pairs into a changes object.
func changesOf(pairs ...string) string {
	var m []string
	for i := 0; i < len(pairs); i += 2 {
		m = append(m, fmt.Sprintf("%q:%s", pairs[i], pairs[i+1]))
	}
	return "{" + strings.Join(m, ",") + "}"
}

func hunk(os, ol, ns, nl int, lines ...string) convmodel.Hunk {
	return convmodel.Hunk{OldStart: os, OldLines: ol, NewStart: ns, NewLines: nl, Lines: lines}
}

func TestFileChange(t *testing.T) {
	const at = base + 2000
	cases := map[string]struct {
		changes, summary, input string
		diff                    convmodel.Diff
	}{
		"add": {changesOf("/a", `{"type":"add","content":"a\nb\n"}`), "/a", `{"changes":[{"path":"/a","type":"add"}]}`,
			convmodel.Diff{Path: "/a", Added: 2, Created: true, Hunks: []convmodel.Hunk{hunk(0, 0, 1, 2, "+a", "+b")}}},
		"add empty": {changesOf("/a", added(0)), "/a", `{"changes":[{"path":"/a","type":"add"}]}`,
			convmodel.Diff{Path: "/a", Created: true}},
		"delete": {changesOf("/a", `{"type":"delete","content":"a\n\nb"}`), "/a", `{"changes":[{"path":"/a","type":"delete"}]}`,
			convmodel.Diff{Path: "/a", Removed: 3, Hunks: []convmodel.Hunk{hunk(1, 3, 0, 0, "-a", "-", "-b")}}},
		"update": {changesOf("/a", updated("junk\n@@ -1 +1,2 @@ func f()\n a\n+b\n\n@@ -9,2 +10 @@\n-c\n\\ No newline at end of file\nd\n", "null")),
			"/a", `{"changes":[{"path":"/a","type":"update"}]}`,
			convmodel.Diff{Path: "/a", Added: 1, Removed: 1, Hunks: []convmodel.Hunk{
				hunk(1, 1, 1, 2, " a", "+b", " "), hunk(9, 2, 10, 1, "-c", `\ No newline at end of file`, " d")}}},
		"lone CR ends a line": {changesOf("/a", updated("@@ -1 +1,2 @@\n-old\r+new\r+b\r\n", "null")), "/a", `{"changes":[{"path":"/a","type":"update"}]}`,
			convmodel.Diff{Path: "/a", Added: 2, Removed: 1, Hunks: []convmodel.Hunk{hunk(1, 1, 1, 2, "-old\r", "+new\r", "+b\r")}}},
		"delete with lone CR": {changesOf("/a", `{"type":"delete","content":"a\r\rb\r\nc\r"}`), "/a", `{"changes":[{"path":"/a","type":"delete"}]}`,
			convmodel.Diff{Path: "/a", Removed: 4, Hunks: []convmodel.Hunk{hunk(1, 4, 0, 0, "-a\r", "-\r", "-b\r", "-c\r")}}},
		"rename and edit": {changesOf("/a", updated("@@ -1 +1 @@\n-a\n+b\n", `"/n"`)),
			"/n", `{"changes":[{"move_path":"/n","path":"/a","type":"update"}]}`,
			convmodel.Diff{Path: "/n", Added: 1, Removed: 1, Hunks: []convmodel.Hunk{hunk(1, 1, 1, 1, "-a", "+b")}}},
		"rename only": {changesOf("/a", updated("", `"/n"`)), "/n", `{"changes":[{"move_path":"/n","path":"/a","type":"update"}]}`,
			convmodel.Diff{Path: "/n"}},
		"move to itself": {changesOf("/a", updated("", `"/a"`)), "/a", `{"changes":[{"path":"/a","type":"update"}]}`,
			convmodel.Diff{Path: "/a"}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			c.diff.Exact = true
			want := &convmodel.Step{ID: "s", At: at, StartedAt: at, Status: convmodel.StepDone, Kind: convmodel.StepEdit,
				Tool: "apply_patch", Summary: c.summary, Input: json.RawMessage(c.input), Diff: &c.diff}
			got := one(t, fileChanges(c.changes, `,"status":"completed","stdout":"M /a","stderr":"noise"`), "")
			if !reflect.DeepEqual(got, want) {
				g, _ := json.Marshal(got)
				t.Errorf("step = %s", g)
			}
		})
	}
}

// paths lists the display paths of a step's diffs, and kept the hunk lines of each.
func paths(s *convmodel.Step) (p []string, kept []int, total int) {
	diffs := s.Diffs
	if s.Diff != nil {
		diffs = []convmodel.Diff{*s.Diff}
	}
	for _, d := range diffs {
		n := 0
		for _, h := range d.Hunks {
			n += len(h.Lines)
		}
		p, kept, total = append(p, d.Path), append(kept, n), total+n
	}
	return p, kept, total
}

func TestFileChangeSeveral(t *testing.T) {
	s := one(t, fileChanges(changesOf("/b", added(1), "/a", added(2)), ""), "")
	if p, _, _ := paths(s); s.Diff != nil || !reflect.DeepEqual(p, []string{"/a", "/b"}) || s.Summary != "2 files" ||
		string(s.Input) != `{"changes":[{"path":"/a","type":"add"},{"path":"/b","type":"add"}]}` {
		t.Errorf("paths %v, summary %q, input %s", p, s.Summary, s.Input)
	}
	var many []string
	for i := range 51 {
		many = append(many, fmt.Sprintf("/f%02d", i), added(0))
	}
	s = one(t, fileChanges(changesOf(many...), ""), "")
	if len(s.Diffs) != 50 || s.OmittedDiffs != 1 || s.Summary != "51 files" || s.Diffs[49].Path != "/f49" {
		t.Errorf("%d diffs, %d omitted, summary %q", len(s.Diffs), s.OmittedDiffs, s.Summary)
	}
}

func TestFileChangeInputIsCapped(t *testing.T) {
	var many []string
	for i := range 50 {
		many = append(many, fmt.Sprintf("/%s/%02d", strings.Repeat("d", 400), i), added(1))
	}
	if s := one(t, fileChanges(changesOf(many...), ""), ""); !s.InputTruncated || len(s.Input) > convmodel.MaxInput || len(s.Diffs) != 50 {
		t.Errorf("input %d bytes, truncated %v, %d diffs", len(s.Input), s.InputTruncated, len(s.Diffs))
	}
}

func TestFileChangeLines(t *testing.T) {
	// one file over the cap, as a diff of two hunks
	body := strings.Repeat("-o\n+n\n", 150)
	s := one(t, fileChanges(changesOf("/a", updated("@@ -1,150 +1,150 @@\n"+body+"@@ -900,150 +900,150 @@\n"+body, "null")), ""), "")
	if _, _, total := paths(s); total != 400 || !s.Diff.Truncated || s.Diff.Added != 300 || s.Diff.Removed != 300 || len(s.Diff.Hunks) != 2 {
		t.Errorf("total %d, %+d/-%d, %d hunks", total, s.Diff.Added, s.Diff.Removed, len(s.Diff.Hunks))
	}
	long := strings.Repeat("é", convmodel.MaxDiffLine)
	s = one(t, fileChanges(changesOf("/a", updated("@@ -1 +1 @@\n+"+long+"\n", "null")), ""), "")
	if got := len(s.Diff.Hunks[0].Lines[0]); got > convmodel.MaxDiffLine {
		t.Errorf("line of %d bytes", got)
	}

	// the big file sorts first; the small ones stay whole
	s = one(t, fileChanges(changesOf("/a", added(1000), "/b", added(30), "/c", `{"type":"delete","content":"1\n2\n"}`), ""), "")
	if _, kept, _ := paths(s); !reflect.DeepEqual(kept, []int{368, 30, 2}) || !s.Diffs[0].Truncated || s.Diffs[0].Added != 1000 ||
		s.Diffs[0].Hunks[0].NewLines != 1000 || s.Diffs[1].Truncated || s.Diffs[2].Removed != 2 {
		t.Errorf("kept %v, %+v", kept, s.Diffs[0].Added)
	}

	// equal counts: the earlier path gets its share first
	s = one(t, fileChanges(changesOf("/c", added(300), "/b", added(300), "/a", added(300)), ""), "")
	if _, kept, _ := paths(s); !reflect.DeepEqual(kept, []int{300, 100, 0}) || s.Diffs[2].Added != 300 || !s.Diffs[2].Truncated {
		t.Errorf("kept %v", kept)
	}

	// an omitted file takes no share, however few its lines
	var many []string
	for i := range 50 {
		many = append(many, fmt.Sprintf("/f%02d", i), added(20))
	}
	s = one(t, fileChanges(changesOf(append(many, "/z", added(1))...), ""), "")
	if _, _, total := paths(s); total != 400 || s.OmittedDiffs != 1 {
		t.Errorf("total %d, omitted %d", total, s.OmittedDiffs)
	}
}

func TestFileChangeClash(t *testing.T) {
	edit := updated("", "null")
	to := func(p string) string { return updated("", fmt.Sprintf("%q", p)) }
	cases := map[string]struct {
		changes []string
		want    []string
	}{
		"onto an edited file": {[]string{"/a", to("/b"), "/b", edit}, []string{"/a", "/b"}},
		"a chain":             {[]string{"/a", to("/b"), "/b", to("/c"), "/c", edit}, []string{"/a", "/b", "/c"}},
		"two onto one":        {[]string{"/a", to("/x"), "/b", to("/x")}, []string{"/a", "/b"}},
		"the innocent one too": {[]string{"/a", to("/b"), "/b", edit, "/m", to("/n")},
			[]string{"/a", "/b", "/m"}},
		"no clash sorts by new path": {[]string{"/a", to("/z"), "/m", edit}, []string{"/m", "/z"}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			s := one(t, fileChanges(changesOf(c.changes...), ""), "")
			if p, _, _ := paths(s); !reflect.DeepEqual(p, c.want) {
				t.Errorf("paths = %v", p)
			}
			for i := 1; i < len(c.changes); i += 2 {
				if _, move, ok := strings.Cut(c.changes[i], `"move_path":"`); ok && !strings.Contains(string(s.Input), `"move_path":"`+strings.TrimSuffix(move, `"}`)) {
					t.Errorf("input lost a new path: %s", s.Input)
				}
			}
		})
	}
}

func TestFileChangeBadData(t *testing.T) {
	long := "/" + strings.Repeat("p", convmodel.MaxInputString)
	upd := func(d string) string { return fileChanges(changesOf("/a", updated(d, "null")), "") }
	cases := map[string]struct {
		item    string
		lines   int
		skipped map[string]int
	}{
		"empty diff":       {upd(""), 0, nil},
		"header only":      {upd("@@ -1 +1 @@\n"), 0, nil},
		"bad header":       {upd("@@ nonsense\n+a\n@@ -1 +1 @@\n+b\n@@ -x +1 @@\n+c\n"), 1, nil},
		"overflow":         {upd("@@ -99999999999999999999 +1 @@\n+a\n"), 0, nil},
		"no header":        {upd("+a\n-b\n"), 0, nil},
		"mistyped fields":  {fileChanges(changesOf("/a", `{"type":"update","unified_diff":7,"move_path":[1]}`), `,"stderr":3`), 0, nil},
		"mistyped content": {fileChanges(changesOf("/a", `{"type":"add","content":{}}`), ""), 0, nil},
		"changes a string": {fileChanges(`"x"`, ""), 0, nil},
		"no changes":       {`{"type":"FileChange","id":"s"}`, 0, nil},
		"not an object":    {fileChanges(`{"/a":7,"/b":null}`, ""), 0, map[string]int{"file_change:": 2}},
		"unknown type":     {fileChanges(changesOf("/a", `{"type":"chmod"}`), ""), 0, map[string]int{"file_change:chmod": 1}},
		"bad paths": {fileChanges(changesOf("", added(1), long, added(1), "/a", updated("", fmt.Sprintf("%q", long))), ""), 0,
			map[string]int{"file_change:path": 3}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f, got := only(t, done(c.item, ""))
			s := got[0].Step
			p, _, total := paths(s)
			if total != c.lines {
				t.Errorf("%d lines, want %d", total, c.lines)
			}
			if len(p) == 0 && (s.Summary != "" || string(s.Input) != `{"changes":[]}`) {
				t.Errorf("summary %q, input %s", s.Summary, s.Input)
			}
			if sk := f.n.Stats().Skipped; len(sk)+len(c.skipped) > 0 && !reflect.DeepEqual(sk, c.skipped) {
				t.Errorf("skipped = %v", sk)
			}
		})
	}
}

func TestFileChangeOutput(t *testing.T) {
	change := changesOf("/a", added(1))
	for name, c := range map[string]struct {
		fields, denial string
		want           *convmodel.Output
	}{
		"failed":             {`,"status":"failed","stderr":"boom","stdout":"M /a"`, "", out("boom", 1)},
		"declined":           {`,"status":"declined","stderr":"no"`, "declined", out("no", 1)},
		"failed, no stderr":  {`,"status":"failed"`, "", out("", 0)},
		"completed":          {`,"status":"completed","stderr":"warn"`, "", nil},
		"in progress":        {`,"status":"in_progress","stderr":"warn"`, "", nil},
		"status not written": {`,"stderr":"warn"`, "", nil},
	} {
		s := one(t, fileChanges(change, c.fields), "")
		if s.Denial != c.denial || !reflect.DeepEqual(s.Output, c.want) {
			t.Errorf("%s: denial %q, output %+v", name, s.Denial, s.Output)
		}
	}
}

func TestFileChangeInputHasNoContent(t *testing.T) {
	f, _ := only(t, done(fileChanges(changesOf(
		"/a", `{"type":"add","content":"SECRET"}`,
		"/b", `{"type":"delete","content":"SECRET"}`,
		"/c", updated("@@ -1 +1 @@\n+SECRET\n", "null")), ""), ""))
	b, err := json.Marshal(f.n.Conversation())
	if err != nil {
		t.Fatal(err)
	}
	var c convmodel.Conversation
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	if in := string(c.Turns[0].Items[0].Step.Input); strings.Contains(in, "SECRET") {
		t.Errorf("input = %s", in)
	}
}
