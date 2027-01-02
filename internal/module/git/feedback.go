package git

import (
	"context"
	"strconv"
	"time"
)

const (
	maxFeedbackChecks = 10
	maxLogs           = 3
	logsBudget        = 20 * time.Second
)

// Feedback is what goes back to the agent from the branch's pull request: its failed checks and unresolved review threads.
type Feedback struct {
	Provider       string          `json:"provider"`
	PR             *FeedbackPR     `json:"pr"`
	Checks         []FeedbackCheck `json:"checks"`
	ChecksOmitted  int             `json:"checks_omitted"`
	Threads        []Thread        `json:"threads"`
	ThreadsOmitted int             `json:"threads_omitted"`
}

type FeedbackPR struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
}

type FeedbackCheck struct {
	Name         string `json:"name"`
	URL          string `json:"url"`
	Log          string `json:"log"`
	LogTruncated bool   `json:"log_truncated"`
}

func emptyFeedback() *Feedback {
	return &Feedback{Provider: "github", Checks: []FeedbackCheck{}, Threads: []Thread{}}
}

// feedback finds the pull request first (the cached lookup the PR line shares, no gh slot held), and only then takes its own
// slot for the threads and logs: it never holds a slot while waiting for another.
func (m *Module) feedback(ctx context.Context, cwd string) (*Feedback, error) {
	ri, err := m.locate(ctx, cwd)
	if err != nil {
		return nil, err
	}
	if ri.provider != "github" { // before anything is asked of the server, detached or not
		return nil, errRemoteUnsupported
	}
	if ri.branch == "" {
		return emptyFeedback(), nil
	}
	rv, err := m.pullRequest(ctx, ri)
	if err != nil {
		return nil, err
	}
	if rv.PR == nil {
		return emptyFeedback(), nil
	}
	v, err := m.cached(ctx, ri, "feedback:"+strconv.Itoa(rv.PR.Number), func() (any, error) { return m.gh.feedback(context.Background(), ri, rv) })
	if err != nil {
		return nil, err
	}
	return v.(*Feedback), nil
}

// feedback runs, one after the other: the threads, then the logs of the first maxLogs failed checks that have an Actions job
// (all of them within logsBudget). A log that cannot be had is empty; every other failure fails the whole.
func (g ghRunner) feedback(ctx context.Context, ri remoteInfo, rv *Review) (*Feedback, error) {
	fb := emptyFeedback()
	fb.PR = &FeedbackPR{Number: rv.PR.Number, URL: cleanURL(rv.PR.URL)}
	var err error
	if fb.Threads, fb.ThreadsOmitted, err = g.threads(ctx, ri.owner, ri.repo, rv.PR.Number); err != nil {
		return nil, err
	}
	if rv.Checks == nil {
		return fb, nil
	}
	failing := rv.Checks.Failing[:min(len(rv.Checks.Failing), maxFeedbackChecks)]
	fb.ChecksOmitted = max(0, rv.Checks.Failed-len(failing))
	budget := g.logBudget
	if budget == 0 {
		budget = logsBudget
	}
	lctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	logs := 0
	for _, c := range failing {
		name, _ := clean(c.Name, 200, 1)
		fc := FeedbackCheck{Name: name, URL: cleanURL(c.URL)}
		if job, ok := jobID(c.URL, ri.owner, ri.repo); ok && logs < maxLogs {
			logs++
			if lctx.Err() == nil {
				if fc.Log, fc.LogTruncated, err = g.failedLog(lctx, ri.owner, ri.repo, job); err != nil {
					return nil, err
				}
			}
		}
		fb.Checks = append(fb.Checks, fc)
	}
	return fb, nil
}
