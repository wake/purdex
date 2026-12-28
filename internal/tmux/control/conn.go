package control

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

var (
	ErrNotReady = errors.New("control: not connected")
	errWedged   = errors.New("control: command wedged")
)

// Options: Socket is for tests only (tmux -L); production leaves it empty and uses the default socket like every other fork.
type Options struct {
	Bin     string        // "tmux"
	Socket  string        // "" in production
	Timeout time.Duration // a command waiting past it marks the connection wedged; checked once a second, so the close lands within Timeout+1s (default 5s)
}

type State int

const (
	Down State = iota
	Connecting
	Ready
)

// Conn owns one `tmux -u -C attach -f ignore-size,no-output,read-only[,no-detach-on-destroy]` child and reconnects it.
type Conn struct {
	opts Options
	kick chan struct{}

	idleWait time.Duration // wait after an attempt that never reached Ready; tests shorten it
	verKnown bool          // supervisor goroutine only
	noDetach bool

	mu      sync.Mutex
	state   State
	gen     string
	sess    *session
	stopped bool
	started bool
}

func New(opts Options) *Conn {
	if opts.Bin == "" {
		opts.Bin = "tmux"
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 5 * time.Second
	}
	return &Conn{opts: opts, kick: make(chan struct{}, 1), idleWait: 30 * time.Second}
}

// Start runs the supervisor until ctx ends; it returns at once. Only the first call has effect.
func (c *Conn) Start(ctx context.Context) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.started {
		return
	}
	c.started = true
	go c.supervise(ctx)
}

// Kick says a server/session may exist now: retry immediately.
func (c *Conn) Kick() {
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func (c *Conn) State() State {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

// Generation is "#{pid}:#{start_time}" read right after each connect; "" unless Ready.
func (c *Conn) Generation() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state != Ready {
		return ""
	}
	return c.gen
}

// Run sends one read command; see session.run. ErrNotReady unless Ready, ErrClosed after Start's ctx ended.
func (c *Conn) Run(ctx context.Context, args ...string) (string, error) {
	c.mu.Lock()
	s, st, stopped := c.sess, c.state, c.stopped
	c.mu.Unlock()
	if stopped {
		return "", ErrClosed
	}
	if st != Ready || s == nil {
		return "", ErrNotReady
	}
	return s.run(ctx, args)
}

func (c *Conn) set(st State, gen string, s *session, gauge string) {
	c.mu.Lock()
	c.state, c.gen, c.sess = st, gen, s
	c.mu.Unlock()
	if gauge != "" {
		execstat.SetGaugeText("tmux-control", gauge)
	}
}

func (c *Conn) tmuxArgs(rest ...string) []string {
	var a []string
	if c.opts.Socket != "" {
		a = append(a, "-L", c.opts.Socket)
	}
	return append(a, rest...)
}

var backoff = []time.Duration{0, 250 * time.Millisecond, time.Second, 5 * time.Second}

func (c *Conn) supervise(ctx context.Context) {
	defer func() {
		c.mu.Lock()
		c.stopped, c.state, c.gen, c.sess = true, Down, "", nil
		c.mu.Unlock()
	}()
	idx := 0
	for ctx.Err() == nil {
		execstat.Event("tmux.control.reconnect")
		res := c.connectOnce(ctx)
		if res.disabled {
			<-ctx.Done()
			return
		}
		wait := c.idleWait
		if res.ready {
			if res.stable {
				idx = 0
			}
			wait = backoff[idx]
			idx = min(idx+1, len(backoff)-1)
		}
		if wait > 0 {
			select {
			case <-ctx.Done():
			case <-c.kick:
			case <-time.After(wait):
			}
		}
	}
}

type connResult struct{ ready, stable, disabled bool }

// shortcut: "stable" means Ready for 5s; a connection that flaps faster keeps climbing the backoff.
const stableAfter = 5 * time.Second

type limitedBuf struct{ b bytes.Buffer }

func (l *limitedBuf) Write(p []byte) (int, error) {
	if room := 64<<10 - l.b.Len(); room > 0 {
		l.b.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

func cleanEnv() []string {
	var env []string
	for _, e := range os.Environ() {
		if !strings.HasPrefix(e, "TMUX=") && !strings.HasPrefix(e, "TMUX_PANE=") {
			env = append(env, e)
		}
	}
	return env
}

func (c *Conn) connectOnce(ctx context.Context) (res connResult) {
	c.set(Connecting, "", nil, "")
	defer func() {
		if res.disabled {
			c.set(Down, "", nil, "")
		} else {
			c.set(Down, "", nil, "down")
		}
	}()

	if !c.verKnown {
		vc := execstat.CommandContext(ctx, "tmux.control", c.opts.Bin, c.tmuxArgs("-V")...)
		vc.Env = cleanEnv()
		out, err := vc.Output()
		if err != nil {
			return // not remembered: the next attempt probes again
		}
		connect, noDetach := versionGate(string(out))
		if !connect {
			res.disabled = true
			c.set(Down, "", nil, "disabled:version")
			return
		}
		c.verKnown, c.noDetach = true, noDetach
	}
	noDetach := c.noDetach
	flags := "ignore-size,no-output,read-only"
	if noDetach {
		flags += ",no-detach-on-destroy"
	}
	// The child outlives ctx on purpose: shutdown is graceful (close stdin) and kills only after 1s.
	cmd := execstat.CommandContext(context.Background(), "tmux.control", c.opts.Bin, c.tmuxArgs("-u", "-C", "attach", "-f", flags)...)
	cmd.Env = cleanEnv()
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	var stderr limitedBuf
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return
	}

	closed := make(chan struct{})
	var closeErr error
	s := &session{w: stdin, onClose: func(err error) { closeErr = err; close(closed) }}
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		r := bufio.NewReader(stdout)
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				s.close(io.EOF)
				return
			}
			s.feed(strings.TrimSuffix(line, "\n"))
		}
	}()

	defer func() {
		if ctx.Err() != nil {
			stdin.Close()
			select {
			case <-readerDone:
			case <-time.After(time.Second):
				cmd.Process.Kill()
			}
		} else {
			cmd.Process.Kill()
		}
		<-readerDone
		cmd.Wait()
		s.close(io.EOF)
		<-closed // another closer may still be inside onClose
		if n := stderr.b.Len(); n > 0 {
			first, _, _ := strings.Cut(stderr.b.String(), "\n")
			log.Printf("tmux control: stderr %d bytes, first line %q", n, first)
		}
		if errors.Is(closeErr, ErrForged) {
			execstat.Event("tmux.control.forged")
		}
	}()

	gctx, cancel := context.WithTimeout(ctx, c.opts.Timeout)
	gen, err := s.run(gctx, []string{"display-message", "-p", "#{pid}:#{start_time}"})
	cancel()
	if err != nil {
		return
	}
	c.set(Ready, gen, s, "ready")
	res.ready = true
	readyAt := time.Now()
	defer func() { res.stable = time.Since(readyAt) >= stableAfter }()

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-closed:
			return
		case <-tick.C:
			if s.headWait() > c.opts.Timeout {
				s.close(errWedged)
			}
		}
	}
}
