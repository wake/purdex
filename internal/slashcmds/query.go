package slashcmds

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

// SourcesUser is --setting-sources for a conversation that reads the person's settings; the other value used is "".
const SourcesUser = "user,project,local"

const (
	queryTimeout = 10 * time.Second
	// exitGrace is how long the CLI gets to leave once stdin is closed, and how long a pipe held by its descendants is waited on.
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

	cmd := execstat.CommandContext(ctx, "slashcmds.query", o.Bin, Args(o.Sources)...)
	cmd.Dir = o.Cwd
	cmd.Env = append([]string{}, o.Env...)
	// Its own group, so that ending it ends what it started. Cancel is only called before Wait returns: never a reaped group.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if err := killGroup(cmd.Process.Pid); !errors.Is(err, syscall.ESRCH) {
			return err
		}
		return os.ErrProcessDone
	}
	cmd.WaitDelay = exitGrace
	out := &responseReader{settled: make(chan struct{})}
	var errBytes byteCount
	cmd.Stdout, cmd.Stderr = out, &errBytes
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return Answer{}, fmt.Errorf("slash command query: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return Answer{}, fmt.Errorf("slash command query: start: %w", err)
	}
	// A failed write shows up as the missing response.
	_, _ = fmt.Fprintf(stdin, `{"type":"control_request","request_id":%q,"request":{"subtype":"initialize"}}`+"\n", requestID)

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var waitErr error
	select {
	case <-out.settled:
		if out.err != nil {
			cancel()
			<-done
			break
		}
		_ = stdin.Close()
		select {
		case <-done:
		case <-time.After(exitGrace):
			cancel()
			<-done
		}
	case waitErr = <-done:
	}

	// Wait has returned, so the readers are finished and their fields are safe to read.
	select {
	case <-out.settled:
		if out.err == nil {
			return out.answer, nil
		}
		err = out.err
	default:
		if err = ctx.Err(); err == nil {
			err = fmt.Errorf("ended without a response (%v)", waitErr)
		}
	}
	return Answer{}, fmt.Errorf("slash command query: %w; stderr %d bytes", err, errBytes)
}

type byteCount int

func (c *byteCount) Write(p []byte) (int, error) {
	*c += byteCount(len(p))
	return len(p), nil
}

// responseReader takes the CLI's stdout line by line until the response to requestID, then drops the rest so the CLI is
// never stuck writing. settled is closed once answer or err is set.
type responseReader struct {
	settled chan struct{}
	answer  Answer
	err     error

	buf   []byte
	total int
	done  bool
}

func (r *responseReader) Write(p []byte) (int, error) {
	if r.done {
		return len(p), nil
	}
	if r.total += len(p); r.total > maxOutput {
		r.settle(Answer{}, errors.New("too much output"))
		return len(p), nil
	}
	r.buf = append(r.buf, p...)
	for !r.done {
		line, rest, found := bytes.Cut(r.buf, []byte("\n"))
		if !found {
			break
		}
		r.buf = rest
		r.line(line)
	}
	return len(p), nil
}

func (r *responseReader) settle(a Answer, err error) {
	r.answer, r.err, r.done, r.buf = a, err, true, nil
	close(r.settled)
}

// line ignores every frame but the response to our request.
func (r *responseReader) line(line []byte) {
	var frame struct {
		Type     string
		Response struct {
			Subtype   string
			RequestID string `json:"request_id"`
			Response  json.RawMessage
		}
	}
	if json.Unmarshal(line, &frame) != nil || frame.Type != "control_response" || frame.Response.RequestID != requestID {
		return
	}
	if frame.Response.Subtype != "success" {
		r.settle(Answer{}, errors.New("the CLI refused the request"))
		return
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
		r.settle(Answer{}, errors.New("unreadable response"))
		return
	}
	var a Answer
	for _, c := range body.Commands {
		a.Commands = append(a.Commands, Command{Name: c.Name, Aliases: c.Aliases, Hint: c.ArgumentHint, Description: c.Description, Builtin: c.Builtin})
	}
	for _, m := range body.Models {
		a.Models = append(a.Models, Model{Value: m.Value, Name: m.DisplayName, Efforts: m.SupportedEffortLevels,
			Overflow: m.Overflow != nil && m.Overflow != false})
	}
	r.settle(a, nil)
}

// IsQueryArgv reports a command line that ends in exactly the fixed arguments of a query. Empty words are dropped from
// both sides first: darwin's process reader loses them (it splits the joined line on white space, which also splits an
// executable path with spaces, hence only the end is compared).
func IsQueryArgv(argv []string) bool {
	got := nonEmpty(argv)
	return slices.ContainsFunc([]string{SourcesUser, ""}, func(sources string) bool {
		want := nonEmpty(Args(sources))
		return len(got) >= len(want) && slices.Equal(got[len(got)-len(want):], want)
	})
}

func nonEmpty(words []string) []string {
	return slices.DeleteFunc(slices.Clone(words), func(w string) bool { return w == "" })
}
