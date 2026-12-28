package control

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

var (
	ErrNotReady     = errors.New("control: not connected")
	errWedged       = errors.New("control: command wedged")
	errWrongSession = errors.New("control: client left the dedicated session")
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

// Conn owns one `tmux -u -C attach -t =pdx-control -f ignore-size,no-output,read-only` child and reconnects it.
type Conn struct {
	opts Options
	kick chan struct{}

	idleWait    time.Duration // wait after an attempt that never reached Ready; tests shorten it
	verKnown    bool          // supervisor goroutine only
	beforeSub   func()        // test seam: runs after the generation read, before subscriptions are sent
	afterEnsure func()        // test seam: runs after ensureDedicated succeeds, before the attach

	mu      sync.Mutex
	subs    map[*subscriber]struct{}
	wanted  []subscription // refresh-client -B, re-sent on every connect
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
	return &Conn{opts: opts, subs: map[*subscriber]struct{}{}, kick: make(chan struct{}, 1), idleWait: 30 * time.Second}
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
	c.setLocked(st, gen, s)
	c.mu.Unlock()
	if gauge != "" {
		execstat.SetGaugeText("tmux-control", gauge)
	}
}

// setLocked also announces entering ("ready") and leaving ("down") Ready, in the same critical section as the state.
func (c *Conn) setLocked(st State, gen string, s *session) {
	prev := c.state
	c.state, c.gen, c.sess = st, gen, s
	if st == Ready && prev != Ready {
		c.emitLocked(Notification{Name: "ready"})
	} else if st != Ready && prev == Ready {
		c.emitLocked(Notification{Name: "down"})
	}
}

type subscription struct{ name, format string }

type subscriber struct {
	ch   chan Notification
	lost bool // a notification was dropped: the next delivery becomes "ready" (resync everything)
}

// Subscribe registers refresh-client -B name::format; it is sent now if Ready and again after every reconnect.
func (c *Conn) Subscribe(name, format string) {
	line, err := buildSubscribe(name, format)
	if err != nil {
		log.Printf("tmux control: subscribe %q refused: %v", name, err)
		return
	}
	c.mu.Lock()
	c.wanted = append(c.wanted, subscription{name, format})
	s, ready := c.sess, c.state == Ready
	c.mu.Unlock()
	if ready {
		// Background on purpose: Start's ctx is not available here; a closing connection fails this with ErrClosed at once.
		go c.lateSubscribe(s, line)
	}
}

// lateSubscribe sends a subscription on an already-Ready session; a failure closes it so the reconnect re-sends and
// stays out of Ready if the subscription is refused again.
func (c *Conn) lateSubscribe(s *session, line string) {
	if err := c.sendSub(context.Background(), s, line); err != nil {
		s.close(err)
	}
}

func (c *Conn) sendSub(ctx context.Context, s *session, line string) error {
	ctx, cancel := context.WithTimeout(ctx, c.opts.Timeout)
	defer cancel()
	_, err := s.runLine(ctx, line)
	var ce *CommandError
	if errors.As(err, &ce) {
		log.Printf("tmux control: subscription refused: %v", err)
		execstat.Event("tmux.control.subscribe_refused")
	}
	return err
}

// Notifications fans out to each caller (buffer 64). The current state is queued first, under the same lock that
// registers the subscriber, so it cannot miss a transition. The cancel func is idempotent and closes the channel.
func (c *Conn) Notifications() (<-chan Notification, func()) {
	sub := &subscriber{ch: make(chan Notification, 64)}
	c.mu.Lock()
	cur := "down"
	if c.state == Ready {
		cur = "ready"
	}
	sub.ch <- Notification{Name: cur}
	c.subs[sub] = struct{}{}
	c.mu.Unlock()
	return sub.ch, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if _, ok := c.subs[sub]; ok {
			delete(c.subs, sub)
			close(sub.ch)
		}
	}
}

func (c *Conn) emit(n Notification) {
	c.mu.Lock()
	c.emitLocked(n)
	c.mu.Unlock()
}

// emitLocked never blocks: a full subscriber loses the notification and gets "ready" in its place next time.
func (c *Conn) emitLocked(n Notification) {
	for sub := range c.subs {
		out := n
		if sub.lost && n.Name != "down" {
			out = Notification{Name: "ready"}
		}
		select {
		case sub.ch <- out:
			if out.Name == "ready" {
				sub.lost = false
			}
		default:
			sub.lost = true
		}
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
		c.stopped = true
		c.setLocked(Down, "", nil)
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
	downGauge := "down"
	defer func() {
		if res.disabled {
			c.set(Down, "", nil, "")
		} else {
			c.set(Down, "", nil, downGauge)
		}
	}()

	if !c.verKnown {
		vc := execstat.CommandContext(ctx, "tmux.control", c.opts.Bin, c.tmuxArgs("-V")...)
		vc.Env = cleanEnv()
		out, err := vc.Output()
		if err != nil {
			return // not remembered: the next attempt probes again
		}
		connect := versionGate(string(out))
		if !connect {
			res.disabled = true
			c.set(Down, "", nil, "disabled:version")
			return
		}
		c.verKnown = true
	}
	switch c.ensureDedicated(ctx) {
	case dedTaken:
		downGauge = "name_taken"
		return
	case dedDown:
		return
	}
	if c.afterEnsure != nil {
		c.afterEnsure()
	}
	// The child outlives ctx on purpose: shutdown is graceful (close stdin) and kills only after 1s.
	cmd := execstat.CommandContext(context.Background(), "tmux.control", c.opts.Bin, c.tmuxArgs("-u", "-C", "attach", "-t", "="+dedicatedSession, "-f", "ignore-size,no-output,read-only")...)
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
	cmd.WaitDelay = time.Second // bounds the stderr copy if a stalled server holds it open
	if err := cmd.Start(); err != nil {
		return
	}

	closed := make(chan struct{})
	var closeErr error
	var s *session
	notify := func(n Notification) {
		// second line of defence behind detach-on-destroy: never stay attached to a session that is not ours
		if n.Name == "session-changed" && len(n.Args) > 1 && strings.Join(n.Args[1:], " ") != dedicatedSession {
			s.close(errWrongSession)
			return
		}
		c.emit(n)
	}
	s = &session{w: stdin, notify: notify, onClose: func(err error) { closeErr = err; close(closed) }}
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		s.readFrom(stdout)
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
		stdout.Close() // a stalled server keeps the pipe's write end open, so EOF never comes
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
	var owner string
	if err == nil {
		// the session may have been swapped since ensureDedicated: check the marker of the one actually attached.
		// show-options reads the session scope only; a #{@...} format would also take a pane or window option.
		owner, err = s.run(gctx, []string{"show-options", "-v", "-q", ownerOption})
	}
	cancel()
	if err != nil {
		return
	}
	if strings.TrimSpace(owner) != ownerValue {
		nameTaken()
		downGauge = "name_taken"
		return
	}
	if c.beforeSub != nil {
		c.beforeSub()
	}
	// Send every subscription, then flip to Ready in the same critical section that finds nothing left to send.
	for sent := 0; ; {
		c.mu.Lock()
		todo := c.wanted[sent:]
		if len(todo) == 0 {
			c.setLocked(Ready, gen, s)
			c.mu.Unlock()
			break
		}
		todo = slices.Clone(todo)
		c.mu.Unlock()
		for _, w := range todo {
			line, _ := buildSubscribe(w.name, w.format) // validated by Subscribe
			if err := c.sendSub(ctx, s, line); err != nil {
				return
			}
		}
		sent += len(todo)
	}
	execstat.SetGaugeText("tmux-control", "ready")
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
