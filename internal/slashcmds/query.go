package slashcmds

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

// SourcesUser is --setting-sources for a conversation that reads the person's settings; the other value used is "".
const SourcesUser = "user,project,local"

const (
	queryTimeout = 10 * time.Second
	// exitGrace is how long the CLI gets to leave once stdin is closed, and how long Wait waits on a stderr still held open.
	exitGrace = 2 * time.Second
	maxOutput = 4 << 20
	requestID = "pdx-slash-commands"
)

// Options says how to start the CLI.
type Options struct {
	Bin, Cwd, Sources string
	// Env is the whole environment of the CLI; nil is empty, never the daemon's.
	Env []string
}

// Model is one entry of the CLI's model list.
type Model struct {
	Value, Name string
	Efforts     []string
	Overflow    bool
}

// Answer is the part of the CLI's initialize response that is read; the rest (the account) is never decoded.
type Answer struct {
	Commands []Command
	Models   []Model
}

var killGroup = func(pid int) error { return syscall.Kill(-pid, syscall.SIGKILL) }

// Args are the fixed arguments of the query process. Hooks and MCP servers stay off: asking must not run anything.
func Args(sources string) []string {
	return []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--setting-sources", sources, "--strict-mcp-config", "--settings", `{"disableAllHooks":true}`, "--tools", ""}
}

// Query starts claude, asks it to initialize (no message, no model request) and returns its commands and models.
// Errors never carry what the process printed.
func Query(ctx context.Context, o Options) (Answer, error) {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()

	cmd := execstat.Command("slashcmds.query", o.Bin, Args(o.Sources)...)
	cmd.Dir = o.Cwd
	cmd.Env = append([]string{}, o.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} // ending it ends what it started
	cmd.WaitDelay = exitGrace
	var errBytes byteCount
	cmd.Stderr = &errBytes
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return Answer{}, fmt.Errorf("slash command query: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Answer{}, fmt.Errorf("slash command query: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return Answer{}, fmt.Errorf("slash command query: start: %w", err)
	}
	var answer Answer
	settled, drained := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(drained)
		answer, err = readAnswer(stdout)
		close(settled)
		_, _ = io.Copy(io.Discard, stdout) // the CLI must never be stuck writing
	}()
	// A failed write shows up as the missing response.
	_, _ = fmt.Fprintf(stdin, `{"type":"control_request","request_id":%q,"request":{"subtype":"initialize"}}`+"\n", requestID)
	select {
	case <-settled:
		_ = stdin.Close()
		select { // time to leave by itself: it removes its registry file then
		case <-drained:
		case <-time.After(exitGrace):
		case <-ctx.Done():
		}
	case <-ctx.Done():
	}
	// Always, and before Wait: until it is reaped the CLI's number belongs to no other group. An empty group is no error.
	_ = killGroup(cmd.Process.Pid)
	_ = cmd.Wait() // closes stdout, which ends the reader
	<-drained
	if err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return Answer{}, fmt.Errorf("slash command query: %w; stderr %d bytes", err, errBytes)
	}
	return answer, nil
}

type byteCount int

func (c *byteCount) Write(p []byte) (int, error) {
	*c += byteCount(len(p))
	return len(p), nil
}

// readAnswer reads frames up to the response to requestID, maxOutput bytes at most.
func readAnswer(stdout io.Reader) (Answer, error) {
	limited := &io.LimitedReader{R: stdout, N: maxOutput}
	lines := bufio.NewReader(limited)
	for {
		line, err := lines.ReadBytes('\n')
		if a, found, aerr := parseFrame(line); found {
			return a, aerr
		}
		if err != nil {
			if limited.N <= 0 {
				return Answer{}, errors.New("too much output")
			}
			return Answer{}, errors.New("ended without a response")
		}
	}
}

// parseFrame: found is false for every frame but the response to our request.
func parseFrame(line []byte) (a Answer, found bool, err error) {
	var frame struct {
		Type     string
		Response struct {
			Subtype   string
			RequestID string `json:"request_id"`
			Response  json.RawMessage
		}
	}
	if json.Unmarshal(line, &frame) != nil || frame.Type != "control_response" || frame.Response.RequestID != requestID {
		return Answer{}, false, nil
	}
	if frame.Response.Subtype != "success" {
		return Answer{}, true, errors.New("the CLI refused the request")
	}
	var body struct {
		Commands []struct {
			Name, Description, ArgumentHint string
			Aliases                         []string
			Builtin                         bool
		}
		Models []struct {
			Value, DisplayName    string
			SupportedEffortLevels []string
			Overflow              any // only its presence was observed, not its type
		}
	}
	// a decoding error can quote the response, so it is not passed on
	if json.Unmarshal(frame.Response.Response, &body) != nil {
		return Answer{}, true, errors.New("unreadable response")
	}
	for _, c := range body.Commands {
		a.Commands = append(a.Commands, Command{Name: c.Name, Aliases: c.Aliases, Hint: c.ArgumentHint, Description: c.Description, Builtin: c.Builtin})
	}
	for _, m := range body.Models {
		a.Models = append(a.Models, Model{Value: m.Value, Name: m.DisplayName, Efforts: m.SupportedEffortLevels,
			Overflow: m.Overflow != nil && m.Overflow != false})
	}
	return a, true, nil
}

// IsQueryArgv reports a command line that ends in exactly the fixed arguments of a query. Empty words are dropped from
// both sides first: darwin's process reader loses them (it splits the joined line on white space, which also splits an
// executable path with spaces, hence the end is compared). No option may come before them: `--resume <id>` makes it a session.
func IsQueryArgv(argv []string) bool {
	got := nonEmpty(argv)
	return slices.ContainsFunc([]string{SourcesUser, ""}, func(sources string) bool {
		want := nonEmpty(Args(sources))
		n := len(got) - len(want)
		return n >= 0 && slices.Equal(got[n:], want) &&
			!slices.ContainsFunc(got[:n], func(w string) bool { return strings.HasPrefix(w, "-") })
	})
}

func nonEmpty(words []string) []string {
	return slices.DeleteFunc(slices.Clone(words), func(w string) bool { return w == "" })
}
