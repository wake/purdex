package ccnorm

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// reference runs fn with encoding/json doing all the decoding, which is what the one-pass split must agree with.
func reference(fn func()) {
	stdJSONOnly = true
	defer func() { stdJSONOnly = false }()
	fn()
}

// checkSplit compares the split with encoding/json on b; a split that declines (ok false) is always right.
func checkSplit(t *testing.T, b []byte) {
	t.Helper()
	if !json.Valid(b) { // only valid text is compared; the split must still not panic on the rest
		splitObject(b)
		splitArray(b)
		return
	}
	b = bytes.TrimSpace(b)
	switch b[0] {
	case '{':
		var want object
		if err := json.Unmarshal(b, &want); err != nil {
			t.Fatal(err)
		}
		if got, ok := splitObject(b); ok && !maps.EqualFunc(got, want, func(a, b json.RawMessage) bool { return bytes.Equal(a, b) }) {
			t.Fatalf("splitObject(%q) = %q, want %q", b, got, want)
		}
		for _, v := range want {
			checkSplit(t, v)
		}
	case '[':
		var want []json.RawMessage
		if err := json.Unmarshal(b, &want); err != nil {
			t.Fatal(err)
		}
		if got, ok := splitArray(b); !ok || !slices.EqualFunc(got, want, func(a, b json.RawMessage) bool { return bytes.Equal(a, b) }) {
			t.Fatalf("splitArray(%q) = %q %v, want %q", b, got, ok, want)
		}
		for _, v := range want {
			checkSplit(t, v)
		}
	case '"':
		var want string
		if err := json.Unmarshal(b, &want); err != nil {
			t.Fatal(err)
		}
		if got, ok := jsonString(b); !ok || got != want {
			t.Fatalf("jsonString(%q) = %q %v, want %q", b, got, ok, want)
		}
	}
}

var splitCases = []string{
	`{}`, `[]`, ` { } `, `[ ]`, `{"a":1}`, `{ "a" : 1 , "b" : [ 1 , { "c" : "}" } ] }`,
	"{\t\"a\":\n\"x\"\r,\"b\":null}", `{"a":"\\"}`, `{"a":"\\\"","b":"]"}`, `{"a":"\\\\","b":"{"}`,
	`{"a":-1.5e+3,"b":true,"c":false,"d":null}`, `["a\"b","\u00e9","é",[[]],{}]`,
	`{"":""}`, `{"é":"é"}`, "{\"\xff\":\"\xff\"}", `{"type":1,"Type":2}`, `{"a":{"type":"user"},"type":"x"}`, `{"a":1,"a":2}`, `{"t\u0079pe":"user"}`,
}

func TestSplit_AgreesWithEncodingJSON(t *testing.T) {
	for _, c := range splitCases {
		checkSplit(t, []byte(c))
	}
	for _, l := range genTranscript(1, 2000) {
		checkSplit(t, l)
	}
	for _, c := range []string{`{"a":1}`, `{"a":{"type":"user"},"type":"x"}`, `{ "a" : "\\" }`} {
		if _, ok := splitObject([]byte(c)); !ok {
			t.Errorf("splitObject declined %s", c)
		}
	}
	// what the split does not judge itself goes to encoding/json
	for _, c := range []string{`{"type":"x","type":"user"}`, `{"t\u0079pe":"user"}`, "{\"\xff\":1}", `{"a":1}x`, `{"a":1,}`, `{"a"}`, `{"a":}`, `{"a":"`, `{`} {
		if _, ok := splitObject([]byte(c)); ok {
			t.Errorf("splitObject took %q", c)
		}
	}
}

func FuzzSplit(f *testing.F) {
	for _, c := range splitCases {
		f.Add([]byte(c))
	}
	for _, l := range genTranscript(2, 60) {
		f.Add(l)
	}
	f.Fuzz(checkSplit)
}

// transcripts are the golden inputs (subagent files included) and generated ones.
func transcripts(t *testing.T) map[string][][]byte {
	t.Helper()
	out := map[string][][]byte{}
	for seed := range uint64(4) {
		out[fmt.Sprintf("generated %d", seed)] = genTranscript(seed, 700)
	}
	for _, pat := range []string{"*/input.jsonl", "*/children/*.input.jsonl"} {
		files, err := filepath.Glob(filepath.Join("..", "..", "..", "testdata", "conversation", "v1", "cc-transcript", pat))
		if err != nil || len(files) == 0 {
			t.Fatalf("no fixtures for %s (%v)", pat, err)
		}
		for _, p := range files {
			out[p] = bytes.Split(bytes.TrimSuffix(mustRead(t, p), []byte("\n")), []byte("\n"))
		}
	}
	return out
}

// outcome is everything a caller can see of a normalizer after lines: the model, the header, the queue, the counters.
func outcome(t *testing.T, lines [][]byte, segment int, feed func(n *Normalizer, l []byte)) string {
	t.Helper()
	n := New(Options{SessionID: sidA})
	for i, l := range lines {
		if segment > 0 && i%segment == 0 { // rows of an earlier segment come again
			n.Segment(true)
			for _, old := range lines[max(0, i-3):i] {
				feed(n, old)
			}
		}
		feed(n, l)
	}
	title, usage, queued := n.Header()
	st := n.Stats()
	return jsonOf(t, []any{n.Conversation(), title, usage, queued, n.HiddenQueued(), st.Lines, st.BadJSON, st.Skipped})
}

func plainFeed(t *testing.T) func(*Normalizer, []byte) {
	return func(n *Normalizer, l []byte) {
		if _, err := n.Feed(n.Next(), l); err != nil {
			t.Fatal(err)
		}
	}
}

// The split changes nothing a caller can see: same model, header, queue and counters as with encoding/json alone.
func TestSplit_SameOutcomeAsEncodingJSON(t *testing.T) {
	for name, lines := range transcripts(t) {
		for _, segment := range []int{0, 40} {
			var want string
			reference(func() { want = outcome(t, lines, segment, plainFeed(t)) })
			if got := outcome(t, lines, segment, plainFeed(t)); got != want {
				t.Errorf("%s (segment %d): the outcome differs from encoding/json's", name, segment)
			}
		}
	}
}

// A line is the caller's buffer: nothing of the model may point into it, or a kept piece would hold the whole line.
func TestSplit_ModelKeepsNothingOfTheLine(t *testing.T) {
	buf := make([]byte, 0, 1<<20)
	for name, lines := range transcripts(t) {
		want := outcome(t, lines, 0, plainFeed(t))
		got := outcome(t, lines, 0, func(n *Normalizer, l []byte) {
			buf = append(buf[:0], l...)
			plainFeed(t)(n, buf)
			for i := range buf {
				buf[i] = '#'
			}
		})
		if got != want {
			t.Errorf("%s: the model changed when the line's buffer was reused", name)
		}
	}
}

// Every row type the package tests for must be in readTypes, else its rows would be taken without a check.
func TestReadTypes_CoverWhatTheNormalizerHandles(t *testing.T) {
	pkgs, err := parser.ParseDir(token.NewFileSet(), ".", func(fi fs.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	handled := map[string]bool{}
	add := func(e ast.Expr) {
		if bl, ok := e.(*ast.BasicLit); ok && bl.Kind == token.STRING {
			s, _ := strconv.Unquote(bl.Value)
			handled[s] = true
		}
	}
	isTyp := func(e ast.Expr) bool {
		sel, ok := e.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "typ" {
			return false
		}
		x, ok := sel.X.(*ast.Ident)
		return ok && x.Name == "l" // the row; a block's typ is another thing
	}
	for _, f := range pkgs["ccnorm"].Files {
		ast.Inspect(f, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.SwitchStmt:
				if x.Tag != nil && isTyp(x.Tag) {
					for _, c := range x.Body.List {
						for _, e := range c.(*ast.CaseClause).List {
							add(e)
						}
					}
				}
			case *ast.BinaryExpr:
				if isTyp(x.X) {
					add(x.Y)
				}
			}
			return true
		})
	}
	if !maps.Equal(handled, readTypes) {
		t.Errorf("the normalizer handles %v, readTypes has %v", slices.Sorted(maps.Keys(handled)), slices.Sorted(maps.Keys(readTypes)))
	}
	for typ := range readTypes {
		if !ReadsRow(typ, "turn_duration", "queued_command") {
			t.Errorf("ReadsRow says %q is never read", typ)
		}
	}
}

// A subagent's file read as one (its rows are left out of the main conversation, so the test above does not see them).
func TestSplit_SameSubagentAsEncodingJSON(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join("..", "..", "..", "testdata", "conversation", "v1", "cc-transcript", "*", "children", "*.input.jsonl"))
	if len(files) == 0 {
		t.Fatal("no subagent fixtures")
	}
	for _, p := range files {
		read := func() string {
			items, st, err := NormalizeSubagent(bytes.NewReader(mustRead(t, p)), strings.TrimSuffix(filepath.Base(p), ".input.jsonl"))
			if err != nil || len(items) == 0 {
				t.Fatalf("%s: %d items, %v", p, len(items), err)
			}
			return jsonOf(t, []any{items, st})
		}
		var want string
		reference(func() { want = read() })
		if got := read(); got != want {
			t.Errorf("%s: the items differ from encoding/json's", p)
		}
	}
}

// The one difference from encoding/json: a broken row of a type nobody reads can count as its type, not as bad JSON.
func TestUnreadRow_BrokenInsideCountsAsItsType(t *testing.T) {
	cases := []struct{ line, reason string }{
		{`{"type":"api-request","x":{"a" 1}}`, "type:api-request"},
		{`{"type":"api-request","x":"\q"}`, "type:api-request"},
		{`{"type":"api-request","x":[}}`, "type:api-request"},
		// the type itself, and a number or literal of the row's own level, are checked
		{"{\"type\":\"api-request\t\"}", ""},
		{"{\"type\":\"api-request\x00\"}", ""},
		{`{"type":"api-request","x":tru}`, ""},
		{`{"type":"api-request","x":01}`, ""},
		// a row that is read, or whose type is in doubt, is checked whole
		{`{"type":"attachment","uuid":"u","attachment":{"type":"hook_success","x":[1 2]}}`, ""},
		{`{"type":"user","uuid":"u","x":{"a" 1}}`, ""},
		{`{"type":"attachment","uuid":"u","attachment":{"type":"queued_command","x":[1 2]}}`, ""},
		{`{"type":"api-request","type":"user","x":{"a" 1}}`, ""},
		{`{"type":7,"x":{"a" 1}}`, ""},
		{`{"x":{"type":"api-request","a" 1}}`, ""},
		{`{"type":"api-request","x":{"a":1}`, ""},
	}
	for _, c := range cases {
		n := New(Options{})
		plainFeed(t)(n, []byte(c.line))
		st := n.Stats()
		if want := map[bool]int{true: 1, false: 0}[c.reason == ""]; st.BadJSON != want || c.reason != "" && st.Skipped[c.reason] != 1 {
			t.Errorf("%s: BadJSON %d, skipped %v", c.line, st.BadJSON, st.Skipped)
		}
		reference(func() {
			r := New(Options{})
			plainFeed(t)(r, []byte(c.line))
			if r.Stats().BadJSON != 1 {
				t.Errorf("%s is not broken", c.line)
			}
		})
	}
}

// A broken row between a compaction and its summary ends the wait, whatever its type; a good one does not, also with the
// Unicode white space around it that the normalizer trims.
func TestUnreadRow_CompactionWaitAsEncodingJSON(t *testing.T) {
	for _, row := range []string{`{"type":"api-request","x":{"a" 1}}`, `{"type":"api-request","x":[}}`, "{\"type\":\"api-request\",\"\t\":1}", "\u00a0{\"type\":\"api-request\"}\u00a0"} {
		lines := [][]byte{userRow("u1", 1, "go"), compactBoundary("cb", 2, "auto"), []byte(row), compactSummaryRow("cs", 3)}
		var want string
		reference(func() { want = outcome(t, lines, 0, plainFeed(t)) })
		if got := outcome(t, lines, 0, plainFeed(t)); got != want {
			t.Errorf("%q: the outcome differs from encoding/json's\n got %s\nwant %s", row, got, want)
		}
	}
}

// An attachment nobody shows still moves what later rows depend on (the entrypoint, the uuids of a segment), so a broken
// one must stay without effect.
func TestBrokenAttachment_MovesNothing(t *testing.T) {
	broken := `{"type":"attachment","uuid":"5f0c1c6e-0000-4000-8000-000000000001","entrypoint":"sdk-cli","attachment":{"type":"hook_success","x":[1 2]}}`
	reply := assistantText("5f0c1c6e-0000-4000-8000-000000000001", 3, "kept")
	n := New(Options{})
	n.Segment(true)
	plainFeed(t)(n, userRow("u1", 1, "go"))
	plainFeed(t)(n, []byte(broken))
	if n.entry != "cli" {
		t.Errorf("entrypoint = %q after a broken row", n.entry)
	}
	n.Segment(false)
	plainFeed(t)(n, reply)
	if n.Stats().Skipped["replayed_uuid"] != 0 {
		t.Error("a broken row's uuid hid a good one")
	}
}

// Rows nobody reads still count, one each, against the wait for a compaction's summary.
func TestUnreadRow_CountsInTheCompactionWait(t *testing.T) {
	unread := []string{`{"type":"api-request","x":{"type":"user"}}`, `{"type":"attachment","uuid":"h","attachment":{"type":"hook_success"}}`}
	for _, u := range unread {
		for _, gap := range []int{maxCompactGap, maxCompactGap + 1} {
			n := New(Options{})
			plainFeed(t)(n, compactBoundary("cb", 1, "auto"))
			for range gap {
				plainFeed(t)(n, []byte(u))
			}
			plainFeed(t)(n, compactSummaryRow("cs", 2))
			if got, want := n.Stats().Skipped["compact_summary"] == 0, gap <= maxCompactGap; got != want {
				t.Errorf("%d rows between: summary taken = %v, want %v", gap, got, want)
			}
		}
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
