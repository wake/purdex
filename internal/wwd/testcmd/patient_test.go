package testcmd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/wake/purdex/internal/wwd/client"
	"github.com/wake/purdex/internal/wwd/wire"
)

// shortSock is a socket path under /tmp (a socket path is limited to ~104 bytes).
func shortSock(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "wwd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return filepath.Join(dir, "w.sock")
}

func serveWWD(t *testing.T, h http.Handler) string {
	t.Helper()
	sock := shortSock(t)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return sock
}

func shortClient(sock string, timeout time.Duration) *client.Client {
	c := client.New(sock)
	c.Timeout = timeout
	return c
}

// hang never answers: the request ends when the caller gives up.
func hang(_ http.ResponseWriter, r *http.Request) {
	_, _ = r.Body.Read(make([]byte, 1<<20)) // the server only notices a gone caller once the body is read
	<-r.Context().Done()
}

func answerInfo(w http.ResponseWriter, _ *http.Request) {
	b, err := os.ReadFile(filepath.Join("..", "wire", "testdata", "info.json"))
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	w.Write(b)
}

func TestPatientWaitsForInfoAndSubmitOnly(t *testing.T) {
	const short, long = 100 * time.Millisecond, 8 * time.Second
	release := make(chan struct{})
	held := func(answer http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
				answer(w, r)
			case <-r.Context().Done():
			}
		}
	}
	mux := http.NewServeMux()
	entered := make(chan struct{}, 8)
	note := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { entered <- struct{}{}; h(w, r) }
	}
	mux.HandleFunc("GET /v1/info", note(held(answerInfo)))
	mux.HandleFunc("POST /v1/jobs", note(held(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(`{"id":"j_slow"}`)) })))
	mux.HandleFunc("GET /v1/pool", hang)
	base := shortClient(serveWWD(t, mux), short)
	p := NewPatient(base, long)

	infoErr, submitErr := make(chan error, 1), make(chan error, 1)
	go func() { _, err := p.Info(context.Background()); infoErr <- err }()
	go func() { _, err := p.Submit(context.Background(), struct{}{}); submitErr <- err }()
	for range 2 {
		select {
		case <-entered:
		case err := <-infoErr:
			t.Fatalf("Info ended before wwd answered: %v", err)
		case err := <-submitErr:
			t.Fatalf("Submit ended before wwd answered: %v", err)
		}
	}
	// asked after the two above, so when these have timed out the two have waited longer than the short timeout
	if _, err := base.Info(context.Background()); !errors.Is(err, client.ErrUnavailable) {
		t.Fatalf("the underlying client: %v", err)
	}
	if _, err := base.Submit(context.Background(), struct{}{}); !errors.Is(err, client.ErrUnavailable) {
		t.Fatalf("the underlying client: %v", err)
	}
	close(release)
	if err := <-infoErr; err != nil {
		t.Errorf("Info: %v", err)
	}
	if err := <-submitErr; err != nil {
		t.Errorf("Submit: %v", err)
	}
	start := time.Now()
	if _, err := API(p).(poolReader).Pool(context.Background()); !errors.Is(err, client.ErrUnavailable) || time.Since(start) >= long/2 {
		t.Errorf("Pool keeps the short timeout: %v after %v", err, time.Since(start))
	}
}

func TestNoWWDIsSaidOnlyWhenNothingListens(t *testing.T) {
	refused := shortSock(t)
	ln, err := net.Listen("unix", refused)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	for name, sock := range map[string]string{"no socket": shortSock(t), "nothing listens": refused} {
		code, _, errOut := run(t, Options{Args: args(t, "lint"), API: client.New(sock)})
		if code != ExitNoWWD || !strings.HasPrefix(errOut, "pdx test: wwd is not running on this host") {
			t.Errorf("%s: code %d err %q", name, code, errOut)
		}
	}
}

// infoAnswered answers Info by itself, so that only Submit can meet the client's short timeout, however busy the machine is.
type infoAnswered struct{ *client.Client }

func (infoAnswered) Info(context.Context) (wire.Info, error) { return wire.Info{Alias: "mlab"}, nil }

func TestASlowWWDIsNotCalledNotRunning(t *testing.T) {
	slowSubmit := http.NewServeMux()
	slowSubmit.HandleFunc("POST /v1/jobs", hang)
	slowInfo := http.NewServeMux()
	slowInfo.HandleFunc("GET /v1/info", hang)

	for name, tc := range map[string]struct {
		h    http.Handler
		argv []string
		want string
	}{
		"info":   {slowInfo, []string{"lint"}, "pdx test: wwd did not answer; nothing was submitted"},
		"adhoc":  {slowInfo, []string{"--adhoc", "--", "true"}, ""},
		"submit": {slowSubmit, []string{"lint"}, "pdx test: wwd did not answer; the job may be accepted: check `pdx jobs`, do not resend"},
	} {
		c := shortClient(serveWWD(t, tc.h), 500*time.Millisecond)
		o := Options{Args: args(t, tc.argv...), API: c}
		if name == "submit" {
			o.API = infoAnswered{c}
		}
		if name == "adhoc" { // still runs here, unrecorded
			g := &fakeGate{}
			o.Gate, o.Recorder, o.Env = g, neverRecorder{t}, os.Environ()
			if code, _, _ := run(t, o); code != ExitOK || g.calls != 1 {
				t.Errorf("adhoc: code %d gate %d", code, g.calls)
			}
			continue
		}
		code, _, errOut := run(t, o)
		if code != ExitNoWWD || !strings.HasPrefix(errOut, tc.want) || !strings.Contains(errOut, "context deadline exceeded") || strings.Contains(errOut, "not running") {
			t.Errorf("%s: code %d err %q", name, code, errOut)
		}
	}
}

// wwd has the POST in all of these, and the caller learns no job id: it is told to look, and the job is sent once.
func TestASubmissionWithoutAUsableAnswerIsNotSentAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		answer http.HandlerFunc
		code   int
		want   string
	}{
		"cut":        {func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }, ExitNoWWD, "pdx test: wwd did not answer;"},
		"unreadable": {func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(`{"id":""}`)) }, ExitFailed, "pdx test: unreadable answer;"},
	} {
		var posts atomic.Int32
		mux := http.NewServeMux()
		mux.HandleFunc("POST /v1/jobs", func(w http.ResponseWriter, r *http.Request) { posts.Add(1); tc.answer(w, r) })
		code, _, errOut := run(t, Options{Args: args(t, "lint"), API: infoAnswered{client.New(serveWWD(t, mux))}})
		if code != tc.code || !strings.HasPrefix(errOut, tc.want+" the job may be accepted: check `pdx jobs`, do not resend") || posts.Load() != 1 {
			t.Errorf("%s: code %d posts %d err %q", name, code, posts.Load(), errOut)
		}
	}
}

// cancellingInfo is a caller who leaves right after wwd answered Info, so the interrupt cuts git while the job is prepared.
type cancellingInfo struct {
	*fakeAPI
	cancel context.CancelFunc
}

func (a cancellingInfo) Info(ctx context.Context) (wire.Info, error) {
	a.cancel()
	return a.fakeAPI.Info(ctx)
}

// cancellingPool is a caller who leaves while the pool is asked.
type cancellingPool struct {
	*fakeAPI
	cancel context.CancelFunc
}

func (a cancellingPool) Pool(ctx context.Context) (wire.Pool, error) {
	a.cancel()
	return wire.Pool{}, ctx.Err()
}

func TestAnInterruptBeforeTheSubmitSendsNothing(t *testing.T) {
	for name, wrap := range map[string]func(*fakeAPI, context.CancelFunc) API{
		"prepare": func(a *fakeAPI, c context.CancelFunc) API { return cancellingInfo{a, c} },
		"pool":    func(a *fakeAPI, c context.CancelFunc) API { return cancellingPool{a, c} },
	} {
		ctx, cancel := context.WithCancel(context.Background())
		api := &fakeAPI{}
		var so, se bytes.Buffer
		code := Run(ctx, Options{Args: args(t, "go-changed", "a.test.ts"), API: wrap(api, cancel), Dir: labelRepo(t), Stdout: &so, Stderr: &se})
		if code != ExitCancelled || api.submitted != 0 || se.String() != "pdx test: interrupted; nothing was submitted\n" {
			t.Errorf("%s: code %d submitted %d err %q", name, code, api.submitted, se.String())
		}
		cancel()
	}
}

func TestAFailedWaitNamesTheJobWhateverTheCause(t *testing.T) {
	const id = "j_01MB4398Z6AN488GKT71P87SHB" // of the real length: the release gate shows 100 characters
	for name, tc := range map[string]struct {
		err  error
		code int
		why  string
	}{
		"slow":    {fmt.Errorf("%w: %w", client.ErrUnavailable, context.DeadlineExceeded), ExitNoWWD, "wwd did not answer"},
		"gone":    {fmt.Errorf("%w: %w", client.ErrUnavailable, syscall.ECONNREFUSED), ExitNoWWD, "wwd is not running"},
		"refused": {&client.StatusError{Code: 404, Body: "no such job"}, ExitFailed, "wwd answered 404"},
	} {
		api := &fakeAPI{resp: wire.JobSubmissionResponse{ID: id}, waitErr: tc.err}
		code, _, errOut := run(t, Options{Args: args(t, "lint"), API: api})
		if code != tc.code || !strings.HasPrefix(errOut, "pdx test: job "+id+" was accepted, do not resend: "+tc.why) || !strings.Contains(errOut[:100], tc.why) || !strings.HasSuffix(errOut, "see pdx jobs show "+id+"\n") {
			t.Errorf("%s: code %d err %q", name, code, errOut)
		}
	}
}

func TestAnInterruptBeforeTheWaitIsNotWwdsFault(t *testing.T) {
	for name, tc := range map[string]struct {
		route string
		argv  []string
		want  string
	}{
		"info":   {"GET /v1/info", []string{"lint"}, "pdx test: interrupted; nothing was submitted\n"},
		"local":  {"GET /v1/info", []string{"one-file", "a.test.ts"}, "pdx test: interrupted; nothing was submitted\n"},
		"adhoc":  {"GET /v1/info", []string{"--adhoc", "--", "true"}, "pdx test: interrupted; nothing was submitted\n"},
		"submit": {"POST /v1/jobs", []string{"lint"}, "pdx test: interrupted; the job may be accepted: check `pdx jobs`, do not resend\n"},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		mux := http.NewServeMux()
		if tc.route != "GET /v1/info" {
			mux.HandleFunc("GET /v1/info", answerInfo)
		}
		mux.HandleFunc(tc.route, func(w http.ResponseWriter, r *http.Request) { cancel(); hang(w, r) })
		g := &fakeGate{}
		var so, se bytes.Buffer
		o := Options{Args: args(t, tc.argv...), API: client.New(serveWWD(t, mux)), Dir: sharedRepo, Stdout: &so, Stderr: &se, Env: os.Environ()}
		if name == "local" || name == "adhoc" {
			o.Gate = g
		}
		code := Run(ctx, o)
		if code != ExitCancelled || se.String() != tc.want || g.calls != 0 {
			t.Errorf("%s: code %d gate %d err %q", name, code, g.calls, se.String())
		}
		cancel()
	}
}
