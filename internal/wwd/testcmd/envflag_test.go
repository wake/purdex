package testcmd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/wwd/wire"
)

// Every environment here is made up, and a failure prints no output of a run and no value.
const fakeValue = "fake-do-not-leak"

func fakeEnv() []string { return []string{"PATH=/bin", "FAKE_TOKEN=" + fakeValue} }

func TestParseEnvFlag(t *testing.T) {
	a, err := ParseArgs(strings.Fields("--env A_TOKEN go-pkg --env=B_TOKEN ./x"))
	if err != nil || !slices.Equal(a.Env, []string{"A_TOKEN", "B_TOKEN"}) || a.Task != "go-pkg" || !slices.Equal(a.TaskArgs, []string{"./x"}) {
		t.Errorf("task: env %q task %q args %q err %v", a.Env, a.Task, a.TaskArgs, err)
	}
	a, err = ParseArgs(strings.Fields("--adhoc --env A_TOKEN -- x --env y"))
	if err != nil || !slices.Equal(a.Env, []string{"A_TOKEN"}) || !slices.Equal(a.Argv(), []string{"x", "--env", "y"}) {
		t.Errorf("adhoc: env %q argv %q err %v", a.Env, a.Argv(), err)
	}
	for i, line := range []string{
		"--env A_TOKEN=" + fakeValue + " one-file",
		"--env=A_TOKEN=" + fakeValue + " one-file",
		"--class --env=A_TOKEN=" + fakeValue + " one-file",
		"--env " + fakeValue + " one-file", // not a variable name
		"one-file --env",
		"--list --env A_TOKEN",
	} {
		_, err := ParseArgs(strings.Fields(line))
		switch {
		case err == nil:
			t.Errorf("case %d: accepted", i)
		case strings.Contains(err.Error(), fakeValue):
			t.Errorf("case %d: the error repeats the word", i)
		}
	}
}

func TestTheReportNamesTheWithheldVariablesSecond(t *testing.T) {
	for _, c := range []struct {
		name, how string
		argv      []string
		streamed  bool
		dir       func(*testing.T) string
	}{
		{"a task", "to pass one: --env NAME, or name it in the task's env", []string{"one-file", "a.test.ts"}, false, func(*testing.T) string { return sharedRepo }},
		{"an ad-hoc command", "to pass one: pdx test --adhoc --env NAME -- …", []string{"--adhoc", "--", "x"}, true, noManifestRepo},
	} {
		dir := c.dir(t)
		for _, code := range []int{0, 1} {
			var so, se bytes.Buffer
			var before string // stderr when the command starts
			g := &fakeGate{code: code, onRun: func() { before = se.String() }}
			Run(context.Background(), Options{Args: args(t, c.argv...), API: &fakeAPI{}, Gate: g, Dir: dir, Stdout: &so, Stderr: &se,
				Env: []string{"PATH=/bin", "Z_TOKEN=" + fakeValue, "FAKE_TOKEN=" + fakeValue}})
			line := "withheld 2 secret-looking variable(s): FAKE_TOKEN, Z_TOKEN (" + c.how + ")"
			report, want := so.String(), 1
			if c.streamed {
				report = strings.TrimPrefix(se.String(), before)
				if !strings.Contains(before, line) {
					t.Errorf("%s, exit %d: the line is not printed before the command starts", c.name, code)
				}
				if code != 0 {
					want = 2
				}
			}
			if n := strings.Count(so.String()+se.String(), line); n != want {
				t.Errorf("%s, exit %d: the line is printed %d times, want %d", c.name, code, n, want)
			}
			if lines := strings.Split(report, "\n"); (!c.streamed || code != 0) && (len(lines) < 2 || lines[1] != line) {
				t.Errorf("%s, exit %d: the report's second line is not the withheld line", c.name, code)
			}
			if strings.Contains(so.String()+se.String(), fakeValue) {
				t.Errorf("%s, exit %d: the output holds a value", c.name, code)
			}
		}
		_, out, errOut := run(t, Options{Args: args(t, c.argv...), API: &fakeAPI{}, Gate: &fakeGate{}, Dir: dir, Env: []string{"PATH=/bin"}})
		if strings.Contains(out+errOut, "withheld") {
			t.Errorf("%s: a line although nothing was withheld", c.name)
		}
	}
}

// The failures and the tail come after the line, however long they are; in JSON it is a field before the summary.
func TestAPrintedReportPutsTheWithheldNamesBeforeTheOutput(t *testing.T) {
	sum := wire.Summary{Failed: 50, Tail: []string{"x"}}
	for i := range 50 {
		sum.Failures = append(sum.Failures, wire.Failure{Name: fmt.Sprint("T", i), Message: "a\nb\nc\nd"})
	}
	r := Report{Task: "one-file", State: wire.StateFailed, Withheld: []string{"FAKE_TOKEN"}, Summary: &sum}
	var text, js bytes.Buffer
	Print(&text, r, false)
	if lines := strings.Split(text.String(), "\n"); !strings.HasPrefix(lines[1], "withheld 1 secret-looking variable(s): FAKE_TOKEN ") {
		t.Errorf("the second line is %q", lines[1])
	}
	Print(&js, r, true)
	var back Report
	if err := json.Unmarshal(js.Bytes(), &back); err != nil || !slices.Equal(back.Withheld, []string{"FAKE_TOKEN"}) {
		t.Errorf("withheld = %v, err %v", back.Withheld, err)
	}
	if w, s := strings.Index(js.String(), `"withheld"`), strings.Index(js.String(), `"summary"`); w < 0 || w > s {
		t.Errorf("withheld is at %d, summary at %d", w, s)
	}
}

func TestEnvFlagPassesTheVariableToARunHere(t *testing.T) {
	for _, c := range []struct {
		name string
		argv []string
		dir  func(*testing.T) string
	}{
		{"a task", []string{"--env", "FAKE_TOKEN", "one-file", "a.test.ts"}, func(*testing.T) string { return sharedRepo }},
		{"an ad-hoc command", []string{"--adhoc", "--env", "FAKE_TOKEN", "--", "x"}, noManifestRepo},
	} {
		g, rec := &fakeGate{}, &capture{}
		code, out, errOut := run(t, Options{Args: args(t, c.argv...), API: &fakeAPI{}, Gate: g, Recorder: rec, Dir: c.dir(t), Env: fakeEnv()})
		if code != 0 || !slices.Contains(g.last.Env, "FAKE_TOKEN="+fakeValue) {
			t.Errorf("%s: code %d, or the command lacks FAKE_TOKEN", c.name, code)
		}
		if strings.Contains(out+errOut, "withheld") || strings.Contains(errOut, "--env") {
			t.Errorf("%s: a complaint about a variable that was passed", c.name)
		}
		// the job that is recorded is the command, not how this caller's environment was filtered
		body, err := json.Marshal(rec.bodies)
		if err != nil || len(rec.bodies) != 1 || strings.Contains(string(body), "FAKE_TOKEN") || strings.Contains(string(body), "--env") {
			t.Errorf("%s: %d records, err %v, or a record holds the flag", c.name, len(rec.bodies), err)
		}
	}
}

// The word may be a token typed by mistake that happens to be a valid variable name: the warning gives its place, not the word.
func TestEnvFlagForAVariableThatIsNotSetSaysWhichOneAndRuns(t *testing.T) {
	const typed = "ghp_fake00000000"
	g := &fakeGate{}
	code, out, errOut := run(t, Options{Args: args(t, "--env", "FAKE_TOKEN", "--env", typed, "one-file", "a.test.ts"), API: &fakeAPI{}, Gate: g, Env: fakeEnv()})
	if code != 0 || g.calls != 1 {
		t.Errorf("code %d, gate calls %d", code, g.calls)
	}
	if !strings.Contains(errOut, "--env #2: not set in this environment") || strings.Contains(errOut, "--env #1") {
		t.Error("the warning does not name the second --env alone")
	}
	if strings.Contains(out+errOut, typed) {
		t.Error("the output repeats the word given to --env")
	}
}

func TestEnvFlagIsRefusedForATaskThatIsQueued(t *testing.T) {
	api := &fakeAPI{}
	code, _, errOut := run(t, Options{Args: args(t, "--env", "FAKE_TOKEN", "lint"), API: api, Gate: &fakeGate{}, Env: fakeEnv()})
	if code != ExitUsage || api.submitted != 0 || !strings.Contains(errOut, "--env") {
		t.Errorf("code %d, submitted %d", code, api.submitted)
	}
}
