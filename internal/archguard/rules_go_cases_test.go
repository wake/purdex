package archguard

import (
	"maps"
	"strings"
	"testing"
)

func goFile(path, body string) sourceFile {
	return sourceFile{path, []byte("package a\n\nimport (\n\"net/http\"\n\"time\"\n)\n\n" + body + "\n")}
}

func wantCounts(t *testing.T, r rule, files []sourceFile, want map[string]int) {
	t.Helper()
	got, err := r.count(files)
	if err != nil || !maps.Equal(got, want) {
		t.Errorf("%s: count = %v, %v, want %v", r.name, got, err, want)
	}
}

func TestGoTestSleep(t *testing.T) {
	const sleep = "func f() { time.Sleep(1) }"
	wantCounts(t, goTestSleep, []sourceFile{
		goFile("internal/a/x_test.go", "func f() { time.Sleep(1); go func() { time /* c */ . Sleep(2) }() }"),
		goFile("internal/a/y_test.go", sleep),
		goFile("internal/a/x.go", sleep),
		goFile("internal/b/x_test.go", "// time.Sleep(1)\nvar s = \"time.Sleep(1)\"\nfunc f() { clock.Sleep(1) }"),
		goFile("internal/c/x_test.go", "func f() { (time.Sleep)(1) }"),
		{"internal/d/x_test.go", []byte("package d\nimport clock \"time\"\nfunc f() { clock.Sleep(1) }\n")},
		{"internal/e/x_test.go", []byte("package e\nfunc f() { time := fake{}; time.Sleep(1) }\n")}, // not the standard library's
	}, map[string]int{"internal/a": 3, "internal/c": 1, "internal/d": 1})
}

func TestGoResponseHelper(t *testing.T) {
	const w = "(w http.ResponseWriter, status int, v any) {}"
	wantCounts(t, goResponseHelper, []sourceFile{
		goFile("internal/a/x.go", "func writeJSON"+w+"\nfunc writeJSONStatus"+w+"\nfunc writeJSONError"+w+
			"\nfunc writeErr"+w+"\nfunc writeError"+w),
		goFile("internal/b/x.go", "import h \"net/http\"\nfunc writeJSON(w h.ResponseWriter, v any) {}"),
		goFile("internal/b/y.go", "func (m *Module) writeJSON(w http.ResponseWriter, v any) {}"),
		goFile("internal/c/x.go", "func writeJSON(w io.Writer, v any) {}\nfunc WriteJSON"+w+"\nfunc jsonError"+w+
			"\nfunc writeErr() {}\nfunc other(w http.ResponseWriter) {}\n// func writeError"+w+
			"\nvar s = \"func writeJSON(w http.ResponseWriter)\""),
		goFile("internal/c/x_test.go", "func writeJSON"+w),
		goFile("internal/d/x.go", "import \"example.com/wire\"\nfunc writeError(w wire.ResponseWriter) {}"),
	}, map[string]int{"internal/a": 5, "internal/b": 2})
}

func TestGoRulesSyntaxError(t *testing.T) {
	for _, c := range []struct {
		r    rule
		file sourceFile
	}{
		{goTestSleep, goFile("internal/a/bad_test.go", "func f() { time.Sleep(1)")},
		{goResponseHelper, goFile("internal/a/bad.go", "func writeJSON(w http.ResponseWriter) {")},
	} {
		if _, err := c.r.count([]sourceFile{c.file}); err == nil || !strings.Contains(err.Error(), c.file.path) {
			t.Errorf("%s: error %v, want one naming %s", c.r.name, err, c.file.path)
		}
	}
}

func TestCountRuleLifecycle(t *testing.T) {
	const file = "internal/x/x_test.go"
	root := fakeRepo(t, nil)
	path := baselinePath(goTestSleep.name)
	sleeps := func(n int) {
		writeFile(t, root, file, "package x\n\nimport \"time\"\n\nfunc f() {\n"+strings.Repeat("time.Sleep(1)\n", n)+"}\n")
	}
	run := func(update bool) report { return runGuard(root, []rule{goTestSleep}, update, false) }
	baseline := func(want string) {
		t.Helper()
		if got := readFile(t, root, path); got != want {
			t.Errorf("baseline = %q, want %q", got, want)
		}
	}

	sleeps(2)
	wantGreen(t, run(true))
	baseline("internal/x\t2\n")
	sleeps(1)
	wantGreen(t, run(false), "可以收緊")
	wantGreen(t, run(true))
	baseline("internal/x\t1\n")
	writeFile(t, root, file, "package x\n\nfunc f() { time.Sleep(1)\n")
	wantRed(t, run(true), file)
	baseline("internal/x\t1\n")
	sleeps(0)
	wantGreen(t, run(true))
	baseline("")
	sleeps(1)
	wantRed(t, run(false), "上限 0")
}
