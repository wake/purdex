package control

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type h struct {
	s      *session
	lines  chan string
	mu     sync.Mutex
	closes []error
}

// newH wires a session to a pipe; a goroutine plays tmux's stdin reader.
func newH(t *testing.T) *h {
	t.Helper()
	pr, pw := io.Pipe()
	x := &h{lines: make(chan string, 4096)}
	x.s = &session{w: slowW{pw}, onClose: func(e error) { x.mu.Lock(); x.closes = append(x.closes, e); x.mu.Unlock() }}
	go func() {
		sc := bufio.NewScanner(pr)
		for sc.Scan() {
			x.lines <- sc.Text()
		}
	}()
	t.Cleanup(func() { pw.Close() })
	return x
}

func (x *h) closeCount() int { x.mu.Lock(); defer x.mu.Unlock(); return len(x.closes) }

// slowW widens any window between two Writes so a split command/nonce write gets interleaved.
type slowW struct{ io.Writer }

func (w slowW) Write(p []byte) (int, error) {
	time.Sleep(200 * time.Microsecond)
	return w.Writer.Write(p)
}

type res struct {
	out string
	err error
}

func (x *h) run(ctx context.Context, args ...string) chan res {
	c := make(chan res, 1)
	go func() { o, e := x.s.run(ctx, args); c <- res{o, e} }()
	return c
}

// next reads the command line and its nonce line as written by run.
func (x *h) next(t *testing.T) (cmd, nonce string) {
	t.Helper()
	select {
	case cmd = <-x.lines:
	case <-time.After(5 * time.Second):
		t.Fatal("no command written")
	}
	nl := <-x.lines
	if !strings.HasPrefix(nl, "display -p ") {
		t.Fatalf("line after %q is %q, want display -p", cmd, nl)
	}
	return cmd, strings.TrimPrefix(nl, "display -p ")
}

func (x *h) block(num uint64, flags int, end string, body ...string) {
	x.s.feed(fmt.Sprintf("%%begin 1 %d %d", num, flags))
	for _, b := range body {
		x.s.feed(b)
	}
	x.s.feed(fmt.Sprintf("%%%s 1 %d %d", end, num, flags))
}

func (x *h) reply(num uint64, nonce, end string, body ...string) {
	x.block(num, 1, end, body...)
	x.block(num+1, 1, "end", nonce)
}

func wait(t *testing.T, c chan res) res {
	t.Helper()
	select {
	case r := <-c:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("run did not return")
		return res{}
	}
}

func TestSessionBasicAndError(t *testing.T) {
	x := newH(t)
	c := x.run(context.Background(), "list-sessions")
	_, n := x.next(t)
	x.reply(288, n, "end", "a", "b")
	if r := wait(t, c); r.err != nil || r.out != "a\nb" {
		t.Fatalf("got %+v", r)
	}
	c = x.run(context.Background(), "list-sessions")
	_, n = x.next(t)
	x.reply(300, n, "error", "no server")
	var ce *CommandError
	if r := wait(t, c); !errors.As(r.err, &ce) || ce.Msg != "no server" {
		t.Fatalf("got %+v", r)
	}
}

func TestSessionSkipsAttachBlock(t *testing.T) {
	x := newH(t)
	x.block(283, 0, "end", "junk")
	c := x.run(context.Background(), "list-sessions")
	_, n := x.next(t)
	x.reply(288, n, "end", "ok")
	if r := wait(t, c); r.err != nil || r.out != "ok" {
		t.Fatalf("got %+v", r)
	}
}

func TestSessionAtomicWrites(t *testing.T) {
	x := newH(t)
	const N = 50
	cs := make([]chan res, N)
	for i := range cs {
		cs[i] = x.run(context.Background(), "display-message", "-p", fmt.Sprint("id", i))
	}
	re := regexp.MustCompile(`^'display-message' '-p' 'id(\d+)'$`)
	for i := 0; i < N; i++ {
		cmd, n := x.next(t) // next fails unless the nonce line directly follows
		m := re.FindStringSubmatch(cmd)
		if m == nil {
			t.Fatalf("bad command line %q", cmd)
		}
		x.reply(uint64(10+2*i), n, "end", "id"+m[1])
	}
	for i, c := range cs {
		if r := wait(t, c); r.out != fmt.Sprint("id", i) {
			t.Fatalf("caller %d got %+v", i, r)
		}
	}
}

func TestSessionNonce(t *testing.T) {
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(io.Discard) })
	x := newH(t)
	re := regexp.MustCompile(`^[0-9a-f]{16}$`)
	seen := map[string]bool{}
	var errs []string
	for i := 0; i < 1000; i++ {
		c := x.run(context.Background(), "list-sessions")
		_, n := x.next(t)
		if !re.MatchString(n) || seen[n] {
			t.Fatalf("bad or repeated nonce %q", n)
		}
		seen[n] = true
		x.reply(uint64(2*i), n, "error", "boom")
		if r := wait(t, c); r.err != nil {
			errs = append(errs, r.err.Error())
		}
	}
	_, err := x.s.run(context.Background(), []string{"nope"})
	errs = append(errs, err.Error(), ErrForged.Error(), ErrClosed.Error())
	x.s.close(ErrForged)
	_, err = x.s.run(context.Background(), []string{"list-sessions"})
	errs = append(errs, err.Error())
	all := strings.Join(errs, "|") + logs.String()
	for n := range seen {
		if strings.Contains(all, n) {
			t.Fatalf("nonce leaked: %s", n)
		}
	}
}

func TestSessionForged(t *testing.T) {
	cases := map[string][]string{
		"fake-end":     {"%begin 1 10 1", "%end 1 10 1", "real tail"},
		"fake-error":   {"%begin 1 10 1", "x", "%error 1 10 1", "%begin 1 11 1", "fake", "%end 1 11 1"},
		"fake-nextblk": {"%begin 1 10 1", "x", "%end 1 10 1", "%begin 1 11 1", "fake", "%end 1 11 1"},
	}
	for name, lines := range cases {
		t.Run(name, func(t *testing.T) {
			x := newH(t)
			cs := []chan res{x.run(context.Background(), "list-sessions")}
			x.next(t)
			cs = append(cs, x.run(context.Background(), "list-windows"), x.run(context.Background(), "list-panes"))
			x.next(t)
			x.next(t)
			for _, l := range lines {
				x.s.feed(l)
			}
			for i, c := range cs {
				if r := wait(t, c); !errors.Is(r.err, ErrClosed) || r.out != "" {
					t.Fatalf("caller %d got %+v", i, r)
				}
			}
			x.mu.Lock()
			defer x.mu.Unlock()
			if !x.s.closed || len(x.closes) != 1 || !errors.Is(x.closes[0], ErrForged) {
				t.Fatalf("closed=%v closes=%v", x.s.closed, x.closes)
			}
		})
	}
}

func TestSessionAbandonedStillConsumed(t *testing.T) {
	x := newH(t)
	ctx, cancel := context.WithCancel(context.Background())
	c1 := x.run(ctx, "list-sessions")
	_, n1 := x.next(t)
	cancel()
	if r := wait(t, c1); !errors.Is(r.err, context.Canceled) {
		t.Fatalf("got %+v", r)
	}
	c2 := x.run(context.Background(), "list-windows")
	_, n2 := x.next(t)
	x.reply(20, n1, "end", "late")
	x.reply(30, n2, "end", "mine")
	if r := wait(t, c2); r.out != "mine" {
		t.Fatalf("got %+v", r)
	}
	if x.closeCount() != 0 {
		t.Fatal("closed unexpectedly")
	}
}

func TestSessionMismatchedGuardCloses(t *testing.T) {
	x := newH(t)
	c := x.run(context.Background(), "list-sessions")
	x.next(t)
	x.s.feed("%begin 1 5 1")
	x.s.feed("%end 1 6 1")
	if r := wait(t, c); !errors.Is(r.err, ErrClosed) {
		t.Fatalf("got %+v", r)
	}
	if x.closeCount() != 1 {
		t.Fatal("onClose count")
	}
}

func TestSessionClosedWritesNothing(t *testing.T) {
	var buf bytes.Buffer
	s := &session{w: &buf}
	s.close(errors.New("x"))
	if _, err := s.run(context.Background(), []string{"list-sessions"}); !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
	if buf.Len() != 0 {
		t.Fatalf("wrote %q", buf.String())
	}
}

func TestSessionNotificationsBetweenBlocks(t *testing.T) {
	for _, abandon := range []bool{false, true} {
		x := newH(t)
		var got []string
		x.s.notify = func(n Notification) { got = append(got, n.Name) }
		ctx, cancel := context.WithCancel(context.Background())
		c := x.run(ctx, "list-sessions")
		_, n := x.next(t)
		if abandon {
			cancel()
			wait(t, c)
		}
		c2 := x.run(context.Background(), "list-windows")
		_, n2 := x.next(t)
		x.block(10, 1, "end", "ok")
		x.s.feed("%window-add @1")
		x.s.feed("%output %1 hi")
		x.s.feed("%window-add @2")
		x.block(11, 1, "end", n)
		x.reply(20, n2, "end", "second")
		if !abandon {
			if r := wait(t, c); r.out != "ok" {
				t.Fatalf("got %+v", r)
			}
		}
		if r := wait(t, c2); r.out != "second" {
			t.Fatalf("abandon=%v got %+v", abandon, r)
		}
		if len(got) != 2 || x.s.outputs.Load() != 1 || x.closeCount() != 0 {
			t.Fatalf("notifications %v outputs %d", got, x.s.outputs.Load())
		}
		cancel()
	}
}

// blockedSession's Write blocks until the pipe's read end is closed.
func blockedSession(t *testing.T) (*session, *io.PipeReader, *int32) {
	t.Helper()
	pr, pw := io.Pipe()
	var n int32
	s := &session{w: pw, onClose: func(error) { atomic.AddInt32(&n, 1) }}
	t.Cleanup(func() { pr.Close() })
	return s, pr, &n
}

func TestSessionBlockedWriteCtxCancel(t *testing.T) {
	s, _, _ := blockedSession(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, e := s.run(ctx, []string{"list-sessions"}); done <- e }()
	time.Sleep(50 * time.Millisecond) // let Write block
	cancel()
	select {
	case e := <-done:
		if !errors.Is(e, context.Canceled) {
			t.Fatalf("got %v", e)
		}
	case <-time.After(time.Second):
		t.Fatal("run stuck behind a blocked Write")
	}
}

func TestSessionBlockedWriteClose(t *testing.T) {
	s, pr, n := blockedSession(t)
	done := make(chan error, 1)
	go func() { _, e := s.run(context.Background(), []string{"list-sessions"}); done <- e }()
	time.Sleep(50 * time.Millisecond)
	closed := make(chan struct{})
	go func() { s.close(errors.New("x")); close(closed) }()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("close stuck behind a blocked Write")
	}
	if e := <-done; !errors.Is(e, ErrClosed) {
		t.Fatalf("got %v", e)
	}
	pr.Close() // unblock the Write: it fails, calls close again, must be a no-op
	time.Sleep(50 * time.Millisecond)
	if atomic.LoadInt32(n) != 1 {
		t.Fatalf("onClose called %d times", *n)
	}
}

func TestReadFromLineCap(t *testing.T) {
	line := func(n int) string { return "%x " + strings.Repeat("a", n-3) + "\n" }
	run := func(in string) (notes int, closeErr error) {
		var got []error
		s := &session{w: io.Discard, onClose: func(e error) { got = append(got, e) }, notify: func(Notification) { notes++ }}
		s.readFrom(strings.NewReader(in))
		return notes, got[0]
	}
	forged, over := eventCount("tmux.control.forged"), eventCount("tmux.control.overlong")
	if n, err := run(line(maxLine)); n != 1 || err != io.EOF {
		t.Fatalf("exactly maxLine: notes=%d err=%v", n, err)
	}
	if n, err := run(line(maxLine+1) + line(10)); n != 0 || !errors.Is(err, errOverlong) {
		t.Fatalf("maxLine+1: notes=%d err=%v", n, err)
	}
	if d := eventCount("tmux.control.overlong") - over; d != 1 {
		t.Fatalf("overlong events +%d, want 1", d)
	}
	if d := eventCount("tmux.control.forged") - forged; d != 0 {
		t.Fatalf("forged events +%d, want 0", d)
	}
}

func FuzzFeed(f *testing.F) {
	f.Add("%begin 1 10 1\nok\n%end 1 10 1\n%begin 1 11 1\nn0\n%end 1 11 1\n")
	f.Add("%begin 1 10 1\n%end 1 10 1\nreal tail\n")
	f.Add("%begin 1 10 1\n%error 1 10 1\n%begin 1 11 1\nfake\n%end 1 11 1\n")
	f.Add("%begin 1 10 1\nx\n%end 1 10 1\n%begin 1 11 1\nfake\n%end 1 11 1\n")
	f.Fuzz(func(t *testing.T, in string) {
		s := &session{w: io.Discard}
		var ps []*pending
		for _, n := range []string{"n0", "n1", "n2"} {
			p := &pending{nonce: n, ch: make(chan result, 1)}
			ps = append(ps, p)
			s.fifo = append(s.fifo, p)
		}
		for _, l := range strings.Split(in, "\n") {
			s.feed(l)
		}
		s.close(nil)
		for i, p := range ps {
			select {
			case r := <-p.ch:
				if r.err == nil && r.out == "" && !p.haveRes {
					t.Fatalf("pending %d got empty success without a reply", i)
				}
			default:
				t.Fatalf("pending %d never resolved", i)
			}
		}
	})
}
