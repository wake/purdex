package queue

import (
	"bufio"
	"io"
	"slices"
	"strings"

	"github.com/wake/purdex/internal/redact"
	"github.com/wake/purdex/internal/wwd/wire"
)

// A job whose dependencies would not install comes back with one line that quotes what the install printed (jobexec.prepareDeps), in the
// summary's tail and again as the log. The worker masks it, but one from before it did sends the credentials of a URL as they came, so
// the line is masked here too before it is kept. Everything else a worker sends is the output of the job, and is kept as it is.
const (
	installFailed = "deps_install_failed: "
	installSaid   = " in a row on this host: " // what the install printed follows; before it is the key, which is no secret
)

func maskRejection(line string) string {
	if !strings.HasPrefix(line, installFailed) {
		return line
	}
	if head, said, ok := strings.Cut(line, installSaid); ok {
		return head + installSaid + redact.Text(said)
	}
	return redact.Text(line)
}

// maskSummary is s with its tail masked; the caller's own is not changed.
func maskSummary(s *wire.Summary) *wire.Summary {
	if s == nil {
		return nil
	}
	c := *s
	c.Tail = slices.Clone(s.Tail)
	for i, line := range c.Tail {
		c.Tail[i] = maskRejection(line)
	}
	return &c
}

// maskLog is body with a log that is such a line masked; any other log is passed through unread. max is the cap on what was uploaded.
func maskLog(body io.Reader, max int64) (io.Reader, error) {
	br := bufio.NewReader(body)
	if head, _ := br.Peek(len(installFailed)); string(head) != installFailed { // a body that broke says so again when it is read
		return br, nil
	}
	b, err := io.ReadAll(io.LimitReader(br, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, ErrLogTooLarge
	}
	return strings.NewReader(maskRejection(string(b))), nil
}
