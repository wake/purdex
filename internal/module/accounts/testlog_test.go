package accounts

import (
	"bytes"
	"io"
	"log"
	"os"
	"sync"
)

// syncBuf is a buffer the log goroutines write and the test reads.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// captureLog sends the standard logger into buf until the returned restore is called.
func captureLog(buf *syncBuf) (restore func()) {
	log.SetOutput(io.MultiWriter(buf, os.Stderr))
	return func() { log.SetOutput(os.Stderr) }
}
