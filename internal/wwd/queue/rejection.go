package queue

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/wake/purdex/internal/redact"
	"github.com/wake/purdex/internal/wwd/wire"
)

// A job whose dependencies would not install comes back unstarted, with one line that quotes what the install printed
// (jobexec.prepareDeps), in the summary's tail and again as the log. The worker masks it, but one from before it did sends the
// credentials of a URL as they came, so the line is masked here too before it is kept. What a job that ran printed is kept as it is.
const (
	installFailed = "deps_install_failed: "
	installSaid   = " in a row on this host" // what the install printed follows; before it is the key, which is no secret
	// oldCut is how much of the end of the output such a worker sends; it cut first, so the first word may be the rest of a URL's password.
	oldCut = 400
	// maxRejection is more than such a line can be: a longer log is something else.
	maxRejection = 64 << 10
)

// cutUserinfo is the rest of a URL up to its @, wherever the cut went through it: in the scheme, in the //, or after them.
var cutUserinfo = regexp.MustCompile(`^[^/\s]*/{0,2}[^/\s]*@`)

func maskRejection(line string) string {
	if !strings.HasPrefix(line, installFailed) {
		return line
	}
	head, said, ok := strings.Cut(line, installSaid)
	if !ok {
		return redact.Text(line)
	}
	if i := oldCutAt(strings.TrimSuffix(said, "\n")); i >= 2 && said[i-2:i] == ": " {
		said = said[:i] + cutUserinfo.ReplaceAllString(said[i:], redact.Mask+"@")
	}
	return head + installSaid + redact.Text(said)
}

// oldCutAt is where the last oldCut bytes of s begin, as they were when the worker cut them: a byte that is no character (the cut may
// have gone through one) came here in JSON as a U+FFFD, which is longer.
func oldCutAt(s string) int {
	i := len(s)
	for n := 0; n < oldCut && i > 0; {
		r, size := utf8.DecodeLastRuneInString(s[:i])
		i -= size
		if r == utf8.RuneError {
			size = 1
		}
		n += size
	}
	return i
}

// maskSummary is the summary of a result as it is kept; the caller's own is not changed.
func maskSummary(req wire.ResultRequest) *wire.Summary {
	if req.Summary == nil || req.Exit != nil || req.StartedAt != nil {
		return req.Summary
	}
	s := *req.Summary
	s.Tail = slices.Clone(s.Tail)
	for i, line := range s.Tail {
		s.Tail[i] = maskRejection(line)
	}
	return &s
}

// maskLog is the log of a job as it is kept: that of a job that came back unstarted is masked, any other (and one too long to be a
// rejection) is passed through. A worker sends the log of such a job after its result.
func (q *Queue) maskLog(ctx context.Context, id string, body io.Reader) (io.Reader, error) {
	var unstarted bool
	err := q.db.QueryRowContext(ctx, `SELECT state = ? AND json_extract(result, '$.exit') IS NULL AND json_extract(result, '$.started_at') IS NULL
		FROM jobs WHERE id = ?`, string(wire.StateFailed), id).Scan(&unstarted)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil || !unstarted {
		return body, err
	}
	b, err := io.ReadAll(io.LimitReader(body, maxRejection+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > q.maxLog {
		return nil, ErrLogTooLarge
	}
	if len(b) > maxRejection {
		return io.MultiReader(bytes.NewReader(b), body), nil
	}
	return strings.NewReader(maskRejection(string(b))), nil
}
