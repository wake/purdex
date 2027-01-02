package git

import (
	"context"
	"crypto/sha256"
	"fmt"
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

func emptyFeedback(provider string) *Feedback {
	return &Feedback{Provider: provider, Checks: []FeedbackCheck{}, Threads: []Thread{}}
}

// shownFailing is the failed checks that go out, and how many of all that failed that leaves out.
func shownFailing(cs *Checks) ([]FailedCheck, int) {
	shown := cs.Failing[:min(len(cs.Failing), maxFeedbackChecks)]
	return shown, max(0, cs.Failed-len(shown))
}

// feedbackCheck is a failed check's name and link, cleaned; the log is the caller's.
func feedbackCheck(c FailedCheck) FeedbackCheck {
	name, _ := clean(c.Name, 200, 1)
	return FeedbackCheck{Name: name, URL: cleanURL(c.URL)}
}

// feedback finds the pull request first (the cached lookup the PR line shares, no gh slot held), and only then takes its own
// slot for the threads and logs (gh's or tea's): it never holds a slot while waiting for another.
func (m *Module) feedback(ctx context.Context, cwd string) (*Feedback, error) {
	ri, err := m.locate(ctx, cwd)
	if err != nil {
		return nil, err
	}
	if ri.branch == "" {
		return emptyFeedback(ri.provider), nil
	}
	rv, err := m.pullRequest(ctx, ri)
	if err != nil {
		return nil, err
	}
	if rv.PR == nil {
		return emptyFeedback(ri.provider), nil
	}
	kind := "feedback:" + strconv.Itoa(rv.PR.Number)
	if rv.Checks != nil && rv.Checks.Failed > 0 { // other failures (a new commit, a rerun) are another lookup: the answer has them in it
		shown, omitted := shownFailing(rv.Checks)
		kind += fmt.Sprintf(":%x", sha256.Sum256(fmt.Appendf(nil, "%d%q", omitted, shown)))
	}
	v, err := m.cached(ctx, ri, kind, func() (any, error) {
		if ri.provider == "gitea" {
			return m.tea.feedback(context.Background(), ri.login, ri.owner, ri.repo, rv)
		}
		return m.gh.feedback(context.Background(), ri, rv)
	})
	if err != nil {
		return nil, err
	}
	return v.(*Feedback), nil
}

// feedback runs, one after the other: the threads, then the logs of the first maxLogs failed checks that have an Actions job
// (all of them within logsBudget). A log that cannot be had is empty; every other failure fails the whole.
func (g ghRunner) feedback(ctx context.Context, ri remoteInfo, rv *Review) (*Feedback, error) {
	fb := emptyFeedback("github")
	fb.PR = &FeedbackPR{Number: rv.PR.Number, URL: cleanURL(rv.PR.URL)}
	var err error
	if fb.Threads, fb.ThreadsOmitted, err = g.threads(ctx, ri.owner, ri.repo, rv.PR.Number); err != nil {
		return nil, err
	}
	if rv.Checks == nil {
		return fb, nil
	}
	failing, omitted := shownFailing(rv.Checks)
	fb.ChecksOmitted = omitted
	budget := g.logBudget
	if budget == 0 {
		budget = logsBudget
	}
	lctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	logs := 0
	for _, c := range failing {
		fc := feedbackCheck(c)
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
