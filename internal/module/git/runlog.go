package git

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
)

const (
	logLines = 30
	logBytes = 2500
)

var (
	jobURLRe    = regexp.MustCompile(`^https://github\.com/([^/]+)/([^/]+)/actions/runs/(\d+)/job/(\d+)$`)
	timestampRe = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\S+Z ?`)
)

// jobID is the Actions job a check's link points to, only when the link is on github.com and in this repo: no other link is fetched.
func jobID(link, owner, repo string) (string, bool) {
	m := jobURLRe.FindStringSubmatch(link)
	if m == nil || !strings.EqualFold(m[1], owner) || !strings.EqualFold(m[2], repo) {
		return "", false
	}
	n, err := strconv.ParseUint(m[4], 10, 63)
	if err != nil {
		return "", false
	}
	return strconv.FormatUint(n, 10), true
}

// failedLog is the excerpt of one failed job's log; a log that cannot be had (expired, too big, timed out) is "" and no error,
// only what stops every gh (no gh, not signed in, rate limited, caller gone) comes back as one.
func (g ghRunner) failedLog(ctx context.Context, owner, repo, job string) (string, bool, error) {
	out, err := g.run(ctx, "gh.runlog", []string{"run", "view", "-R", owner + "/" + repo, "--job", job, "--log-failed"})
	switch {
	case errors.Is(err, errRateLimited), errors.Is(err, errCLIUnauthenticated), errors.Is(err, errCLIMissing), errors.Is(err, context.Canceled):
		return "", false, err
	case err != nil:
		return "", false, nil
	}
	s, cut := excerpt(out)
	return s, cut, nil
}

// excerpt takes the lines up to the last ##[error] (what follows is the runner's clean-up), at most logLines of them and logBytes
// bytes, the oldest going first; with no marker it is the last lines. Each line loses its job, step and timestamp columns.
func excerpt(raw []byte) (string, bool) {
	var lines []string
	last := -1
	clipped := false
	for _, l := range strings.Split(strings.TrimRight(string(raw), "\r\n"), "\n") {
		if p := strings.SplitN(l, "\t", 3); len(p) == 3 {
			l = timestampRe.ReplaceAllString(p[2], "")
		}
		l, c := clean(l, logBytes, 1)
		clipped = clipped || c
		if strings.Contains(l, "##[error]") {
			last = len(lines)
		}
		lines = append(lines, l)
	}
	if last >= 0 {
		lines = lines[:last+1]
	}
	cut := clipped || len(lines) > logLines
	lines = lines[max(0, len(lines)-logLines):]
	size := -1
	for _, l := range lines {
		size += len(l) + 1
	}
	for size > logBytes && len(lines) > 1 {
		size -= len(lines[0]) + 1
		lines, cut = lines[1:], true
	}
	if len(lines) == 0 {
		return "", false
	}
	return strings.Join(lines, "\n"), cut
}
