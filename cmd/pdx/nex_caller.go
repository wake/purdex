package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/cmd/pdx/daemonclient"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/nexcallers"
)

const nexCallerUsage = "usage: pdx nex caller create --name <name> --dir <directory> --model <m>... --effort <e>... --out <file>\n" +
	"                             [--writable <relative path>]... [--max-running N] [--max-turns-per-hour N] [--max-turn-seconds N]\n" +
	"       pdx nex caller list\n" +
	"       pdx nex caller revoke <id>\n" +
	"       (each takes --config <path>, before the id; the token is written to --out, a file that must not exist yet, and never printed)"

const (
	nexCallersPath   = "/api/nex-callers"
	nexCallerTimeout = 30 * time.Second
)

// tokenFile is what writing the token needs of a file; openTokenFile is a seam for the tests.
type tokenFile interface {
	WriteString(string) (int, error)
	Sync() error
	Close() error
}

var openTokenFile = func(path string) (tokenFile, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
}

func isNexCaller(args []string) bool { return len(args) > 0 && args[0] == "caller" }

func runNexCallerMain(args []string) {
	// a hangup too: between the answer and the file, dying would leave a caller whose token nobody has
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	code := runNexCallerCmd(ctx, args, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// runNexCallerCmd implements `pdx nex caller` (caller token spec §4.3): the management of scoped callers on the local daemon.
func runNexCallerCmd(ctx context.Context, args []string, stdout, stderr io.Writer, clientOpts ...daemonclient.Option) int {
	usage := func(msg string) int {
		fmt.Fprintf(stderr, "pdx nex caller: %s\n%s\n", msg, nexCallerUsage)
		return ExitUsage
	}
	if len(args) == 0 {
		return usage("a subcommand is needed")
	}
	fs := flag.NewFlagSet("pdx nex caller", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	cfgPath := fs.String("config", "", "")
	var run func(*daemonclient.Client) int
	switch args[0] {
	case "create":
		var name, dir, out string
		var models, efforts, writable stringList
		fs.StringVar(&name, "name", "", "")
		fs.StringVar(&dir, "dir", "", "")
		fs.StringVar(&out, "out", "", "")
		fs.Var(&models, "model", "")
		fs.Var(&efforts, "effort", "")
		fs.Var(&writable, "writable", "")
		limits := map[string]*int{}
		for _, l := range []string{"max-running", "max-turns-per-hour", "max-turn-seconds"} {
			limits[l] = fs.Int(l, 0, "")
		}
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 0 {
			return usage(fmt.Sprintf("unexpected argument %q", fs.Arg(0)))
		}
		if name == "" || dir == "" || out == "" || len(models) == 0 || len(efforts) == 0 {
			return usage("--name, --dir, --model, --effort and --out are needed")
		}
		dir, err := filepath.Abs(dir)
		if err == nil {
			out, err = filepath.Abs(out)
		}
		if err != nil {
			return usage(err.Error())
		}
		body := map[string]any{"name": name, "dir": dir, "models": models, "efforts": efforts, "writable_paths": writable}
		fs.Visit(func(f *flag.Flag) { // the daemon has the defaults
			if n := limits[f.Name]; n != nil {
				body[strings.ReplaceAll(f.Name, "-", "_")] = *n
			}
		})
		run = func(c *daemonclient.Client) int { return createNexCaller(ctx, c, name, out, body, stdout, stderr) }
	case "list":
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 0 {
			return usage(fmt.Sprintf("unexpected argument %q", fs.Arg(0)))
		}
		run = func(c *daemonclient.Client) int { return listNexCallers(ctx, c, stdout, stderr) }
	case "revoke":
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 1 || !nexcallers.ValidID(fs.Arg(0)) {
			return usage("revoke takes one id, as `pdx nex caller list` shows it")
		}
		run = func(c *daemonclient.Client) int {
			revoked, err := revokeNexCaller(ctx, c, fs.Arg(0))
			if err != nil {
				return nexCallerFailed(stderr, err)
			}
			state := "revoked"
			if !revoked {
				state = "was already revoked"
			}
			fmt.Fprintf(stdout, "%s %s\n", fs.Arg(0), state)
			return ExitOK
		}
	default:
		return usage(fmt.Sprintf("unknown subcommand %q", args[0]))
	}

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		return nexCallerFailed(stderr, err)
	}
	opts := append([]daemonclient.Option{daemonclient.WithStderr(stderr), daemonclient.WithAttemptTimeout(nexCallerTimeout)}, clientOpts...)
	return run(daemonclient.New(strings.TrimSuffix(nexBaseURL(cfg), "/api/nex"), cfg.Token, opts...))
}

func nexCallerFailed(stderr io.Writer, err error) int {
	msg := sanitizeCell(err.Error())
	if errors.Is(err, daemonclient.ErrUnsupported) {
		msg = "not available on this daemon (an older version, or the nex module is off)"
	}
	fmt.Fprintf(stderr, "pdx nex caller: %s\n", msg)
	return ExitError
}

// createNexCaller has the file before the caller, and leaves neither behind when a step fails. No message carries the answer's
// body: the token is in it.
func createNexCaller(ctx context.Context, c *daemonclient.Client, name, out string, body map[string]any, stdout, stderr io.Writer) int {
	f, err := openTokenFile(out)
	if err != nil {
		return nexCallerFailed(stderr, err)
	}
	discard := func() {
		f.Close()
		if err := os.Remove(out); err != nil {
			nexCallerFailed(stderr, err)
		}
	}

	var raw daemonclient.RawBody
	sendCtx, cancel := context.WithTimeout(ctx, nexCallerTimeout)
	_, err = c.Once(sendCtx, http.MethodPost, nexCallersPath, body, &raw) // once: a second one could make a second caller
	cancel()
	var made struct{ ID, Token string }
	if err == nil && (json.Unmarshal(raw, &made) != nil || !nexcallers.ValidID(made.ID)) {
		err = errors.New("the daemon's answer could not be read")
	}
	if err != nil {
		discard()
		nexCallerFailed(stderr, err)
		if !refusedCreate(err) {
			fmt.Fprintf(stderr, "The caller may have been created. Do not just try again: look for %q in `pdx nex caller list` and revoke it.\n", name)
		}
		return ExitError
	}

	if !nexcallers.IsToken(made.Token) {
		err = errors.New("the daemon's answer has no usable token")
	} else if _, err = f.WriteString(made.Token + "\n"); err == nil {
		if err = f.Sync(); err == nil {
			err = f.Close()
		}
	}
	if err != nil {
		discard()
		nexCallerFailed(stderr, err)
		undo := context.WithoutCancel(ctx) // an interrupted create still takes its caller back
		if _, rerr := revokeNexCaller(undo, c, made.ID); rerr != nil {
			nexCallerFailed(stderr, rerr)
			fmt.Fprintf(stderr, "Caller %s exists and could not be revoked. Run: pdx nex caller revoke %s\n", made.ID, made.ID)
		} else {
			fmt.Fprintf(stderr, "Caller %s was revoked again.\n", made.ID)
		}
		return ExitError
	}
	fmt.Fprintf(stdout, "created %s (%s)\ntoken: %d characters, in %s\n", made.ID, name, len(made.Token), out)
	return ExitOK
}

// refusedCreate tells an error after which no caller exists: the daemon said no, or was not there. A 5xx is not one, except the
// daemon's own 503: the store may have failed after it wrote.
func refusedCreate(err error) bool {
	var se *daemonclient.StatusError
	if errors.As(err, &se) {
		return se.Status < 500 || se.API.Error == "nex_callers_unavailable"
	}
	return errors.Is(err, daemonclient.ErrUnsupported) || errors.Is(err, syscall.ECONNREFUSED)
}

func revokeNexCaller(ctx context.Context, c *daemonclient.Client, id string) (bool, error) {
	var out struct{ Revoked bool }
	_, err := c.Do(ctx, http.MethodDelete, nexCallersPath+"/"+id, nil, &out, daemonclient.Idempotent())
	return out.Revoked, err
}

func listNexCallers(ctx context.Context, c *daemonclient.Client, stdout, stderr io.Writer) int {
	var page struct {
		Items []struct {
			ID, Name, Dir   string
			Models, Efforts []string
			WritablePaths   []string `json:"writable_paths"`
			MaxRunning      int      `json:"max_running"`
			MaxTurnsPerHour int      `json:"max_turns_per_hour"`
			MaxTurnSeconds  int      `json:"max_turn_seconds"`
			CreatedAt       int64    `json:"created_at"`
			LastUsedAt      int64    `json:"last_used_at"`
			RevokedAt       int64    `json:"revoked_at"`
		}
	}
	if _, err := c.Do(ctx, http.MethodGet, nexCallersPath, nil, &page); err != nil {
		return nexCallerFailed(stderr, err)
	}
	at := func(ms int64) string { return time.UnixMilli(ms).Format("2006-01-02 15:04") }
	rows := [][]string{{"ID", "NAME", "STATE", "RUNNING", "TURNS/H", "TURN S", "MODELS", "EFFORTS", "WRITABLE", "CREATED", "LAST USED", "DIR"}}
	for _, i := range page.Items {
		state, used, writable := "active", "never", "-"
		if i.RevokedAt != 0 {
			state = "revoked"
		}
		if i.LastUsedAt != 0 {
			used = at(i.LastUsedAt)
		}
		if len(i.WritablePaths) > 0 {
			writable = strings.Join(i.WritablePaths, ",")
		}
		row := []string{i.ID, i.Name, state, strconv.Itoa(i.MaxRunning), strconv.Itoa(i.MaxTurnsPerHour), strconv.Itoa(i.MaxTurnSeconds),
			strings.Join(i.Models, ","), strings.Join(i.Efforts, ","), writable, at(i.CreatedAt), used, i.Dir}
		for n := range row {
			row[n] = sanitizeCell(row[n])
		}
		rows = append(rows, row)
	}
	if err := alignRows(stdout, rows, 2); err != nil {
		return nexCallerFailed(stderr, err)
	}
	return ExitOK
}
