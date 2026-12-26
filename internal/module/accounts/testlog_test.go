package accounts

import (
	"bytes"
	"io"
	"log"
	"os"
)

// captureLog sends the standard logger into buf until the returned restore is called.
func captureLog(buf *bytes.Buffer) (restore func()) {
	log.SetOutput(io.MultiWriter(buf, os.Stderr))
	return func() { log.SetOutput(os.Stderr) }
}
