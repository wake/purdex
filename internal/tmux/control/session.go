package control

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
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
}

type session struct {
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
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", ErrClosed
	}
	p := &pending{nonce: hex.EncodeToString(b[:]), ch: make(chan result, 1)}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return "", ErrClosed
	}
	// One Write under the lock: no other command can slip between cmd and nonce.
	_, werr := s.w.Write([]byte(line + "\ndisplay -p " + p.nonce + "\n"))
	if werr == nil {
		s.fifo = append(s.fifo, p)
	}
	s.mu.Unlock()
	if werr != nil {
		s.close(werr)
		return "", ErrClosed
	}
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
