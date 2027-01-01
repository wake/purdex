package main

import (
	"cmp"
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
	"regexp"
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
	"       pdx nex caller list [--all]\n" +
	"       pdx nex caller audit [--limit N] [--before <entry>] <id>\n" +
	"       pdx nex caller revoke <id>\n" +
	"       (each takes --config <path>, before the id; list shows revoked callers only with --all; the token is written to --out, a file that must not exist yet and is not in --dir, and never printed)"

const (
	nexCallersPath   = "/api/nex-callers"
	nexCallerTimeout = 45 * time.Second
)

// tokenFile is what writing the token needs of a file; openTokenFile is a seam for the tests.
type tokenFile interface {
	WriteString(string) (int, error)
	Stat() (os.FileInfo, error)
	Chmod(os.FileMode) error
	Sync() error
	Close() error
}

var openTokenFile = func(path string) (tokenFile, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
}

// absAsGiven makes p absolute and leaves the rest: filepath.Abs drops ".." by name, where a symlink before it has to be followed.
func absAsGiven(p string) (string, error) {
	if filepath.IsAbs(p) {
		return p, nil
	}
	wd, err := os.Getwd()
	return wd + "/" + p, err
}

// fileIsIn tells whether the file at path would be in dir or below it, whatever links lead there. The directory
// is resolved as the daemon does it, which refuses one that cannot be.
func fileIsIn(path, dir string) bool {
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	top, err := os.Stat(dir)
	if err != nil {
		return true // it cannot be told
	}
	at, _ := filepath.Split(path)
	at, err = filepath.EvalSymlinks(at)
	for err == nil {
		var here os.FileInfo
		if here, err = os.Stat(at); err == nil && os.SameFile(here, top) {
			return true
		}
		if at == filepath.Dir(at) {
			return false
		}
		at = filepath.Dir(at)
	}
	return false // the file cannot be made there either
}

func isNexCaller(args []string) bool { return len(args) > 0 && args[0] == "caller" }

func runNexCallerMain(args []string) {
	// a hangup too: between the answer and the file, dying would leave a caller whose token nobody has
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	signal.Ignore(syscall.SIGPIPE) // likewise: a closed stderr is a failed write, not the end
	code := runNexCallerCmd(ctx, args, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// nexCallerHTTP goes to the daemon and nowhere else: no proxy sees the admin token or a new one, and a redirect does not send a
// create again.
func nexCallerHTTP() *http.Client {
	return &http.Client{
		Transport:     &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// runNexCallerCmd implements `pdx nex caller` (caller token spec §4.3): the management of scoped callers on the local daemon.
func runNexCallerCmd(ctx context.Context, args []string, stdout, stderr io.Writer, clientOpts ...daemonclient.Option) int {
	usage := func(msg string) int {
		fmt.Fprintf(stderr, "pdx nex caller: %s\n%s\n", sanitizeCell(msg), nexCallerUsage)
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
		dir, err := absAsGiven(dir)
		if err != nil {
			return nexCallerFailed(stderr, err)
		}
		if out, err = absAsGiven(out); err != nil {
			return nexCallerFailed(stderr, err)
		}
		if fileIsIn(out, dir) {
			return nexCallerFailed(stderr, errors.New("--out is in --dir, where the caller could read its own token"))
		}
		again := "" // what a command run by hand needs to reach the same daemon, from wherever it is run
		if *cfgPath != "" {
			p, err := absAsGiven(*cfgPath)
			if err != nil {
				return nexCallerFailed(stderr, err)
			}
			again = " --config " + shellQuote(p)
		}
		body := map[string]any{"name": name, "dir": dir, "models": models, "efforts": efforts, "writable_paths": writable}
		fs.Visit(func(f *flag.Flag) { // the daemon has the defaults
			if n := limits[f.Name]; n != nil {
				body[strings.ReplaceAll(f.Name, "-", "_")] = *n
			}
		})
		run = func(c *daemonclient.Client) int {
			return createNexCaller(ctx, c, name, out, again, body, stdout, stderr)
		}
	case "list":
		all := fs.Bool("all", false, "")
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 0 {
			return usage(fmt.Sprintf("unexpected argument %q", fs.Arg(0)))
		}
		run = func(c *daemonclient.Client) int { return listNexCallers(ctx, c, *all, stdout, stderr) }
	case "audit":
		limit, before := fs.Int("limit", 100, ""), fs.Int64("before", 0, "")
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 1 || !nexcallers.ValidID(fs.Arg(0)) || *limit < 1 || *before < 0 {
			return usage("audit takes one id, as `pdx nex caller list --all` shows it")
		}
		run = func(c *daemonclient.Client) int {
			return auditNexCaller(ctx, c, fs.Arg(0), *limit, *before, stdout, stderr)
		}
	case "revoke":
		if err := fs.Parse(args[1:]); err != nil {
			return usage(err.Error())
		}
		if fs.NArg() != 1 || !nexcallers.ValidID(fs.Arg(0)) {
			return usage("revoke takes one id, as `pdx nex caller list` shows it")
		}
		run = func(c *daemonclient.Client) int {
			out, err := revokeNexCaller(ctx, c, fs.Arg(0))
			if err != nil {
				return nexCallerFailed(stderr, err)
			}
			state := "revoked"
			if !*out.Revoked {
				state = "was already revoked"
			}
			fmt.Fprintf(stdout, "%s %s\n", fs.Arg(0), state)
			if len(out.Stopped) > 0 {
				fmt.Fprintf(stdout, "stopped: %s\n", sanitizeCell(strings.Join(out.Stopped, " ")))
			}
			if out.Engine != nil && !*out.Engine {
				fmt.Fprintln(stderr, "pdx nex caller: the engine is not running, so its executions were not looked at")
			}
			if len(out.Failed) == 0 && !out.Pending {
				return ExitOK
			}
			if len(out.Failed) > 0 {
				fmt.Fprintf(stderr, "pdx nex caller: not stopped yet: %s\n", sanitizeCell(strings.Join(out.Failed, " ")))
			}
			if out.Pending {
				fmt.Fprintln(stderr, "pdx nex caller: there may be executions that were not looked at")
			}
			fmt.Fprintln(stderr, "pdx nex caller: the token no longer works; the daemon goes on stopping what runs every 5 seconds, and the same command tries it at once")
			return ExitError
		}
	default:
		return usage(fmt.Sprintf("unknown subcommand %q", args[0]))
	}

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		return nexCallerFailed(stderr, err)
	}
	opts := append([]daemonclient.Option{daemonclient.WithStderr(stderr), daemonclient.WithAttemptTimeout(nexCallerTimeout),
		daemonclient.WithHTTPClient(nexCallerHTTP())}, clientOpts...)
	return run(daemonclient.New(strings.TrimSuffix(nexBaseURL(cfg), "/api/nex"), cfg.Token, opts...))
}

// callerTokenText is any piece of a token: an error can carry the answer's body.
var callerTokenText = regexp.MustCompile(nexcallers.TokenPrefix + `\w*`)

func nexCallerFailed(stderr io.Writer, err error) int {
	msg := callerTokenText.ReplaceAllString(sanitizeCell(err.Error()), "(token)")
	if errors.Is(err, daemonclient.ErrUnsupported) {
		msg = "not available on this daemon (an older version, or the nex module is off)"
	}
	fmt.Fprintf(stderr, "pdx nex caller: %s\n", msg)
	return ExitError
}

// createNexCaller has the file before the caller, and leaves neither behind when a step fails. It undoes first and talks
// after.
func createNexCaller(ctx context.Context, c *daemonclient.Client, name, out, again string, body map[string]any, stdout, stderr io.Writer) int {
	f, err := openTokenFile(out)
	if err != nil {
		return nexCallerFailed(stderr, err)
	}
	made, setupErr := f.Stat()
	errReplaced := fmt.Errorf("%s is no longer the file made here and was left alone", out)
	ours := func() bool {
		now, err := os.Lstat(out)
		return made != nil && err == nil && os.SameFile(made, now)
	}
	discard := func() error {
		f.Close()
		if !ours() {
			return errReplaced
		}
		return os.Remove(out)
	}
	if setupErr == nil {
		setupErr = f.Chmod(0o600) // whatever the umask took away
	}
	if setupErr != nil {
		return nexCallerFailed(stderr, errors.Join(setupErr, discard()))
	}

	var raw daemonclient.RawBody
	sendCtx, cancel := context.WithTimeout(ctx, nexCallerTimeout)
	_, err = c.Once(sendCtx, http.MethodPost, nexCallersPath, body, &raw) // once: a second one could make a second caller
	cancel()
	var got struct{ ID, Token string }
	if err == nil && (json.Unmarshal(raw, &got) != nil || !nexcallers.ValidID(got.ID)) {
		err = errors.New("the daemon's answer could not be read")
	}
	if err != nil {
		derr := discard()
		nexCallerFailed(stderr, err)
		if derr != nil {
			nexCallerFailed(stderr, derr)
		}
		if !refusedCreate(err) {
			fmt.Fprintf(stderr, "The caller may have been created. Do not just try again: look for %q with `pdx nex caller list%s` and revoke it.\n", name, again)
		}
		return ExitError
	}

	if !nexcallers.IsToken(got.Token) {
		err = errors.New("the daemon's answer has no usable token")
	} else if _, err = f.WriteString(got.Token + "\n"); err == nil {
		if err = f.Sync(); err == nil {
			err = f.Close()
		}
	}
	if err == nil && !ours() {
		err = errors.New("the token did not end up at --out")
	}
	if err != nil {
		derr := discard()
		_, rerr := revokeNexCaller(context.WithoutCancel(ctx), c, got.ID) // an interrupted create still takes its caller back
		nexCallerFailed(stderr, err)
		if derr != nil {
			nexCallerFailed(stderr, derr)
		}
		if rerr != nil {
			nexCallerFailed(stderr, rerr)
			fmt.Fprintf(stderr, "Caller %s exists and could not be revoked. Run: pdx nex caller revoke%s %s\n", got.ID, again, got.ID)
		} else {
			fmt.Fprintf(stderr, "Caller %s was revoked again.\n", got.ID)
		}
		return ExitError
	}
	fmt.Fprintf(stdout, "created %s (%s)\ntoken: %d characters, in %s\n", got.ID, name, len(got.Token), sanitizeCell(out))
	return ExitOK
}

// refusedCreate tells an error after which no caller exists: the daemon said no, or was not there. A 5xx is not one, except the
// daemon's own 503: the store may have failed after it wrote. Nor is a redirect or an answer without an error code.
func refusedCreate(err error) bool {
	var se *daemonclient.StatusError
	if errors.As(err, &se) {
		return se.API.Error != "" && (se.Status >= 400 && se.Status < 500 || se.Status == http.StatusServiceUnavailable && se.API.Error == "nex_callers_unavailable")
	}
	return errors.Is(err, daemonclient.ErrUnsupported) || errors.Is(err, syscall.ECONNREFUSED)
}

// revokedCaller is the daemon's answer. An older one has only Revoked.
type revokedCaller struct {
	Revoked         *bool
	Stopped, Failed []string
	Pending         bool
	Engine          *bool
}

func revokeNexCaller(ctx context.Context, c *daemonclient.Client, id string) (out revokedCaller, err error) {
	status, err := c.Do(ctx, http.MethodDelete, nexCallersPath+"/"+id, nil, &out, daemonclient.Idempotent())
	if err == nil && (status != http.StatusOK || out.Revoked == nil) {
		err = errors.New("the daemon's answer does not say the caller was revoked")
	}
	return out, err
}

func listNexCallers(ctx context.Context, c *daemonclient.Client, all bool, stdout, stderr io.Writer) int {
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
	hidden := 0
	for _, i := range page.Items {
		if i.RevokedAt != 0 && !all {
			hidden++
			continue
		}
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
	if hidden > 0 {
		fmt.Fprintf(stderr, "%d revoked not shown; --all shows them\n", hidden)
	}
	return ExitOK
}

func auditNexCaller(ctx context.Context, c *daemonclient.Client, id string, limit int, before int64, stdout, stderr io.Writer) int {
	path := nexCallersPath + "/" + id + "/audit?limit=" + strconv.Itoa(limit)
	if before > 0 {
		path += "&before=" + strconv.FormatInt(before, 10)
	}
	var page struct {
		Items []struct {
			ID, At          int64
			Action, Code    string
			ExecutionID     string `json:"execution_id"`
			Status, Dropped int
		}
		More bool
	}
	if _, err := c.Do(ctx, http.MethodGet, path, nil, &page); err != nil {
		return nexCallerFailed(stderr, err)
	}
	rows := [][]string{{"ENTRY", "TIME", "ACTION", "STATUS", "CODE", "EXECUTION", "NOT KEPT"}}
	for _, i := range page.Items {
		row := []string{strconv.FormatInt(i.ID, 10), time.UnixMilli(i.At).Format("2006-01-02 15:04:05"), i.Action, strconv.Itoa(i.Status), i.Code, i.ExecutionID, strconv.Itoa(i.Dropped)}
		if i.Status == 0 {
			row[3] = "unknown"
		}
		for n := range row {
			row[n] = cmp.Or(sanitizeCell(row[n]), "-")
		}
		rows = append(rows, row)
	}
	if err := alignRows(stdout, rows, 2); err != nil {
		return nexCallerFailed(stderr, err)
	}
	if page.More && len(page.Items) > 0 {
		fmt.Fprintf(stderr, "there are older ones: --before %d\n", page.Items[len(page.Items)-1].ID)
	}
	return ExitOK
}
