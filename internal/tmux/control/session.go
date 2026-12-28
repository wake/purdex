package control

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

var (
	ErrClosed = errors.New("control: connection closed")
	// ErrForged is only passed to onClose; callers always see ErrClosed.
	ErrForged = errors.New("control: reply stream forged or out of sync")
)

// CommandError is tmux's %error reply.
type CommandError struct{ Msg string }

func (e *CommandError) Error() string { return e.Msg }

type result struct {
	out string
	err error
}

type pending struct {
	nonce     string
	ch        chan result // buffer 1: feed never blocks
	abandoned bool
	res       result
	haveRes   bool // command block done, waiting for the nonce block
	sent      time.Time
}

type session struct {
	wmu     sync.Mutex // command+nonce write order; never held by close
	mu      sync.Mutex
	w       io.Writer
	fifo    []*pending
	closed  bool
	onClose func(error)
	notify  func(Notification)
	outputs atomic.Int64

	inBlock bool
	skip    bool // flags 0 block: the attach reply, belongs to no command
	num     uint64
	flags   int
	body    []string
}

func (s *session) run(ctx context.Context, args []string) (string, error) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return "", ErrClosed
	}
	line, err := buildLine(args)
	if err != nil {
		return "", err
	}
	return s.runLine(ctx, line)
}

// runLine sends one already-quoted command line with its trailer nonce.
func (s *session) runLine(ctx context.Context, line string) (string, error) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return "", ErrClosed
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", ErrClosed
	}
	p := &pending{nonce: hex.EncodeToString(b[:]), ch: make(chan result, 1)}
	// wmu orders FIFO append + Write together, so FIFO order is write order and
	// a reply can never precede its pending. The Write runs off this goroutine
	// so a stuck pipe cannot hold up ctx or close.
	go func() {
		s.wmu.Lock()
		defer s.wmu.Unlock()
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			p.ch <- result{err: ErrClosed}
			return
		}
		p.sent = time.Now()
		s.fifo = append(s.fifo, p)
		s.mu.Unlock()
		if _, err := s.w.Write([]byte(line + "\ndisplay -p " + p.nonce + "\n")); err != nil {
			s.close(err)
		}
	}()
	select {
	case r := <-p.ch:
		return r.out, r.err
	case <-ctx.Done():
		s.mu.Lock()
		p.abandoned = true
		s.mu.Unlock()
		return "", ctx.Err()
	}
}

// headWait is how long the oldest unanswered command has waited (0 when none).
func (s *session) headWait() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.fifo) == 0 {
		return 0
	}
	return time.Since(s.fifo[0].sent)
}

func (s *session) feed(line string) {
	var note *Notification
	forged := false
	s.mu.Lock()
	if !s.closed {
		note, forged = s.step(line)
	}
	s.mu.Unlock()
	if forged {
		s.close(ErrForged)
	} else if note != nil && s.notify != nil {
		s.notify(*note)
	}
}

// step runs with mu held.
func (s *session) step(line string) (note *Notification, forged bool) {
	if !s.inBlock {
		switch classify(line) {
		case kindBegin:
			_, n, f, ok := parseGuard(line)
			if !ok || (f != 0 && f != 1) || (f == 1 && len(s.fifo) == 0) {
				return nil, true
			}
			s.inBlock, s.num, s.flags, s.skip, s.body = true, n, f, f == 0, nil
		case kindBody, kindEnd, kindError:
			return nil, true
		default:
			if isOutput(line) {
				s.outputs.Add(1)
			} else {
				n := parseNotification(line)
				note = &n
			}
		}
		return
	}
	k := classify(line)
	if k != kindEnd && k != kindError {
		s.body = append(s.body, line)
		return
	}
	_, n, f, ok := parseGuard(line)
	if !ok {
		s.body = append(s.body, line)
		return
	}
	if n != s.num || f != s.flags {
		return nil, true
	}
	s.inBlock = false
	if s.skip {
		return
	}
	head := s.fifo[0]
	if !head.haveRes {
		head.haveRes = true
		if k == kindError {
			head.res.err = &CommandError{Msg: strings.Join(s.body, "\n")}
		} else {
			head.res.out = strings.Join(s.body, "\n")
		}
		return
	}
	if k != kindEnd || len(s.body) != 1 || s.body[0] != head.nonce {
		return nil, true
	}
	s.fifo = s.fifo[1:]
	if !head.abandoned {
		head.ch <- head.res
	}
	return
}

// close must not wait behind a blocked Write; the supervisor (D1b) kills the child to unblock it.
func (s *session) close(err error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	fifo := s.fifo
	s.fifo = nil
	s.mu.Unlock()
	for _, p := range fifo {
		p.ch <- result{err: ErrClosed}
	}
	if s.onClose != nil {
		s.onClose(err)
	}
}

// maxLine caps one reply line; tmux never sends anything close (a pane path or title is a few hundred bytes).
const maxLine = 1 << 20

var errOverlong = errors.New("control: reply line too long")

// readFrom feeds r line by line until EOF or a line past maxLine, then closes the session.
// It never holds more than maxLine plus one buffer of a line.
func (s *session) readFrom(r io.Reader) {
	br := bufio.NewReaderSize(r, 64<<10)
	var buf []byte
	for {
		frag, err := br.ReadSlice('\n')
		buf = append(buf, frag...)
		n := len(buf)
		if n > 0 && buf[n-1] == '\n' {
			n--
		}
		if n > maxLine {
			execstat.Event("tmux.control.overlong")
			s.close(errOverlong)
			io.Copy(io.Discard, br) // keep the child from blocking on a full pipe until it is killed
			return
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			s.close(io.EOF)
			return
		}
		s.feed(string(buf[:n]))
		buf = buf[:0]
	}
}
