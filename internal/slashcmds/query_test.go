package slashcmds

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The test binary is its own fake claude: FAKE_CLAUDE in the environment Query was given picks the behaviour.
func TestMain(m *testing.M) {
	if mode := os.Getenv("FAKE_CLAUDE"); mode != "" {
		fakeClaude(mode)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

const fakeAccount = "fake-account@example.invalid"

func hold() { <-time.After(30 * time.Second) }

func fakeClaude(mode string) {
	if mode == "hold" {
		hold()
		return
	}
	dir := os.Getenv("FAKE_DIR")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil {
		os.Exit(3)
	}
	var req struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
		Request   struct {
			Subtype string `json:"subtype"`
		} `json:"request"`
	}
	if json.Unmarshal([]byte(line), &req) != nil || req.Type != "control_request" || req.Request.Subtype != "initialize" {
		os.Exit(4)
	}
	answer := func(subtype, id string, after ...string) {
		fmt.Printf(`{"type":"control_response","response":{"subtype":%q,"request_id":%q,"error":"fake-error-text","response":{"account":{"email":%q},"commands":[`+
			`{"name":"compact","description":"d","argumentHint":"[x]","builtin":true,"menuDescription":"m"},{"name":"mine","aliases":["m"]}],`+
			`"models":[{"value":"opus","displayName":"Opus","supportedEffortLevels":["low","high"]},{"value":"old","displayName":"Old","overflow":true}]}}}`+"\n"+strings.Join(after, ""),
			subtype, id, fakeAccount)
	}
	spawnHolder := func() {
		child := exec.Command(os.Args[0])
		child.Env = []string{"FAKE_CLAUDE=hold"}
		child.Stdout = os.Stdout
		if err := child.Start(); err != nil {
			os.Exit(5)
		}
		_ = os.WriteFile(filepath.Join(dir, "holder"), []byte(strconv.Itoa(child.Process.Pid)), 0o600)
	}
	switch mode {
	case "answer":
		cwd, _ := os.Getwd()
		seen, _ := json.Marshal(map[string]any{"args": os.Args[1:], "env": os.Environ(), "cwd": cwd})
		_ = os.WriteFile(filepath.Join(dir, "seen"), seen, 0o600)
		fmt.Println("not json at all")
		fmt.Println(`{"type":"system","subtype":"ui_invalidate"}`)
		answer("error", "someone-else") // not ours: taking it would fail the query
		answer("success", req.RequestID)
		_, _ = io.Copy(io.Discard, os.Stdin)
		// keeps writing after the answer: the reader must go on taking it
		fmt.Println(strings.Repeat("x", 8<<20))
	case "error":
		answer("error", req.RequestID)
	case "silent":
		fmt.Println(`{"type":"system","subtype":"ui_invalidate"}`)
		hold()
	case "exit":
		fmt.Fprint(os.Stderr, "fake-stderr-text")
		os.Exit(1)
	case "huge":
		chunk := strings.Repeat("x", 1<<20) + "\n"
		for range 6 {
			fmt.Print(chunk)
		}
		answer("success", req.RequestID)
		hold()
	case "answer-and-more": // in one write
		answer("success", req.RequestID, strings.Repeat("x", 5<<20))
	case "linger":
		answer("success", req.RequestID)
		hold()
	case "holder-silent":
		spawnHolder()
		hold()
	case "holder-answers":
		spawnHolder()
		answer("success", req.RequestID)
	case "escaped-holder": // outside the group, so only the open stderr matters
		child := exec.Command(os.Args[0])
		child.Env = []string{"FAKE_CLAUDE=hold"}
		child.Stderr = os.Stderr
		child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if child.Start() != nil {
			os.Exit(5)
		}
		_ = os.WriteFile(filepath.Join(dir, "holder"), []byte(strconv.Itoa(child.Process.Pid)), 0o600)
		hold()
	case "holder-exits":
		spawnHolder()
	}
}

func fakeOptions(t *testing.T, mode string) (Options, string) {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	return Options{Bin: bin, Cwd: dir, Sources: SourcesUser, Env: []string{"FAKE_CLAUDE=" + mode, "FAKE_DIR=" + dir}}, dir
}

var fakeAnswer = Answer{
	Commands: []Command{{Name: "compact", Description: "d", Hint: "[x]", Builtin: true}, {Name: "mine", Aliases: []string{"m"}}},
	Models:   []Model{{Value: "opus", Name: "Opus", Efforts: []string{"low", "high"}}, {Value: "old", Name: "Old", Overflow: true}},
}

func TestArgs(t *testing.T) {
	want := []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", "",
		"--strict-mcp-config", "--settings", `{"disableAllHooks":true}`, "--tools", ""}
	if got := Args(""); !slices.Equal(got, want) {
		t.Errorf("Args = %q", got)
	}
}

func TestQuery(t *testing.T) {
	t.Setenv("PDX_TEST_DAEMON_ONLY", "1")
	o, dir := fakeOptions(t, "answer")
	got, err := Query(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, fakeAnswer) {
		t.Errorf("answer = %+v", got)
	}
	if strings.Contains(fmt.Sprintf("%+v", got), fakeAccount) {
		t.Error("the account is in the answer")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "seen"))
	if err != nil {
		t.Fatal(err)
	}
	var seen struct {
		Args, Env []string
		Cwd       string
	}
	if err := json.Unmarshal(raw, &seen); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(seen.Args, Args(SourcesUser)) {
		t.Errorf("args = %q", seen.Args)
	}
	if want, _ := filepath.EvalSymlinks(dir); seen.Cwd != want {
		t.Errorf("cwd = %q, want %q", seen.Cwd, want)
	}
	// only the names are looked at: the values are never printed
	for _, kv := range seen.Env {
		name, _, _ := strings.Cut(kv, "=")
		if name == "PDX_TEST_DAEMON_ONLY" || name == "HOME" {
			t.Errorf("the daemon's %s reached the CLI", name)
		}
	}
}

func TestQueryNilEnvIsEmpty(t *testing.T) {
	// A nil Env must not mean "inherit": the fake is then not a fake and fails as a test binary given unknown flags.
	t.Setenv("FAKE_CLAUDE", "linger")
	o, _ := fakeOptions(t, "")
	o.Env = nil
	if _, err := Query(context.Background(), o); err == nil {
		t.Error("the daemon's environment reached the CLI")
	}
}

func TestQueryFailures(t *testing.T) {
	for _, c := range []struct {
		mode, want string
		limit      time.Duration
	}{
		{"error", "refused", 10 * time.Second},
		{"silent", "deadline", time.Second},
		{"exit", "without a response", 10 * time.Second},
		{"huge", "too much output", 10 * time.Second},
	} {
		t.Run(c.mode, func(t *testing.T) {
			o, _ := fakeOptions(t, c.mode)
			ctx, cancel := context.WithTimeout(context.Background(), c.limit)
			defer cancel()
			start := time.Now()
			got, err := Query(ctx, o)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want it to mention %q", err, c.want)
			}
			for _, leak := range []string{fakeAccount, "fake-error-text", "fake-stderr-text", "xxxx"} {
				if strings.Contains(err.Error(), leak) {
					t.Errorf("the error carries %q", leak)
				}
			}
			if !reflect.DeepEqual(got, Answer{}) {
				t.Errorf("answer = %+v", got)
			}
			if d := time.Since(start); d > 8*time.Second {
				t.Errorf("took %v", d)
			}
		})
	}
}

// The answer is in: a CLI that does not leave is ended, and that is not a failure.
func TestQueryLingeringCLI(t *testing.T) {
	o, _ := fakeOptions(t, "linger")
	var killed []int
	real := killGroup
	killGroup = func(pid int) error { killed = append(killed, pid); return real(pid) }
	defer func() { killGroup = real }()
	start := time.Now()
	got, err := Query(context.Background(), o)
	if err != nil || !reflect.DeepEqual(got, fakeAnswer) {
		t.Fatalf("got %+v, %v", got, err)
	}
	if len(killed) != 1 {
		t.Errorf("killGroup called %d times", len(killed))
	}
	if d := time.Since(start); d > 8*time.Second {
		t.Errorf("took %v", d)
	}
}

// Whatever the CLI started goes with it, however the CLI itself ended, and none of it holds Query.
func TestQueryLeavesNothingBehind(t *testing.T) {
	for _, c := range []struct {
		mode  string
		limit time.Duration
		ok    bool
	}{
		{"holder-silent", 3 * time.Second, false},
		{"holder-answers", 10 * time.Second, true},
		{"holder-exits", 3 * time.Second, false},
	} {
		t.Run(c.mode, func(t *testing.T) {
			o, dir := fakeOptions(t, c.mode)
			ctx, cancel := context.WithTimeout(context.Background(), c.limit)
			defer cancel()
			start := time.Now()
			got, err := Query(ctx, o)
			if (err == nil) != c.ok || c.ok && !reflect.DeepEqual(got, fakeAnswer) {
				t.Errorf("got %+v, %v", got, err)
			}
			if d := time.Since(start); d > c.limit+time.Second {
				t.Errorf("took %v", d)
			}
			raw, err := os.ReadFile(filepath.Join(dir, "holder"))
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(string(raw))
			if err != nil || pid <= 1 {
				t.Fatalf("holder pid %q", raw)
			}
			deadline := time.After(3 * time.Second)
			for !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
				select {
				case <-deadline:
					_ = syscall.Kill(pid, syscall.SIGKILL)
					t.Fatal("the descendant outlived the query")
				case <-time.After(20 * time.Millisecond):
				}
			}
		})
	}
}

// A process that left the group and keeps stderr open does not stretch the time limit.
func TestQueryLimitWithStderrHeldOpen(t *testing.T) {
	o, dir := fakeOptions(t, "escaped-holder")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	start := time.Now()
	_, err := Query(ctx, o)
	if d := time.Since(start); err == nil || d > 3*time.Second {
		t.Errorf("err %v after %v", err, d)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "holder"))
	if err != nil {
		t.Fatal(err)
	}
	if pid, err := strconv.Atoi(string(raw)); err == nil && pid > 1 {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

// The limit is on what comes before the answer.
func TestQueryAnswerFollowedByMore(t *testing.T) {
	o, _ := fakeOptions(t, "answer-and-more")
	if got, err := Query(context.Background(), o); err != nil || !reflect.DeepEqual(got, fakeAnswer) {
		t.Errorf("got %+v, %v", got, err)
	}
}

// The signal goes out while the CLI is still unreaped, so its number cannot have been given to another group.
func TestQueryKillsBeforeReaping(t *testing.T) {
	o, _ := fakeOptions(t, "error") // the CLI leaves by itself
	calls := 0
	real := killGroup
	killGroup = func(pid int) error {
		calls++
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			t.Error("the CLI was reaped before the signal")
		}
		return real(pid)
	}
	defer func() { killGroup = real }()
	if _, err := Query(context.Background(), o); err == nil {
		t.Error("no error")
	}
	if calls != 1 {
		t.Errorf("killGroup called %d times", calls)
	}
}
