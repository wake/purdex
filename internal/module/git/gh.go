package git

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/wake/purdex/internal/gitenv"
)

// What went wrong with the provider (spec 6); none of them carries gh's stderr or the origin address.
var (
	errCLIMissing         = errors.New("provider: not installed")
	errCLIUnauthenticated = errors.New("provider: not signed in")
	errRateLimited        = errors.New("provider: rate limited")
	errProviderTimeout    = errors.New("provider: timeout")
	errProviderFailed     = errors.New("provider: failed")
)

const (
	ghTimeout   = 15 * time.Second
	maxFailing  = 50
	maxNameRune = 200
	prFields    = "number,url,title,state,isDraft,isCrossRepository,statusCheckRollup"
)

// Review is the pull request of a branch and its checks; PR is nil (and Checks absent) when there is none.
type Review struct {
	Provider string  `json:"provider"`
	Branch   string  `json:"branch,omitempty"` // the one that was asked about: HEAD may have moved since the App read its status
	PR       *PR     `json:"pr"`
	Checks   *Checks `json:"checks,omitempty"`
}

type PR struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
	Title  string `json:"title"`
	State  string `json:"state"`
	Draft  bool   `json:"draft"`
}

type Checks struct {
	Passed  int           `json:"passed"`
	Failed  int           `json:"failed"`
	Pending int           `json:"pending"`
	Failing []FailedCheck `json:"failing"`
}

type FailedCheck struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// ghRunner starts the gh CLI; bin is the executable (empty: PATH, then probe), timeout and probe are fields for tests.
// paused, when set, is asked before every gh process: while it says yes none starts. limited is told at once of a rate limit.
type ghRunner struct {
	bin     string
	timeout time.Duration
	probe   []string
	paused  func() bool
	limited func()
	// logBudget is what all the logs of one feedback may take together (empty: 20 seconds).
	logBudget time.Duration
}

// lookCLI finds the CLI called name: bin when set, then PATH, then the places a daemon started by launchd does not have on its
// PATH (probe, a field of the callers for tests).
func lookCLI(name, bin string, probe []string) (string, error) {
	if bin != "" {
		return bin, nil
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	if probe == nil {
		home, _ := os.UserHomeDir()
		probe = []string{"/opt/homebrew/bin", "/usr/local/bin", filepath.Join(home, ".local", "bin")}
	}
	for _, d := range probe {
		p := filepath.Join(d, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", errCLIMissing
}

func ghEnv() []string {
	var env []string
	for _, kv := range gitenv.Clean(os.Environ()) {
		switch name, _, _ := strings.Cut(kv, "="); name {
		case "GH_REPO", "GH_HOST", "GH_DEBUG", "DEBUG", "CLICOLOR_FORCE", "GH_FORCE_TTY": // the last two turn colour back on, in the JSON too
		default:
			env = append(env, kv)
		}
	}
	return append(env, "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_NO_EXTENSION_UPDATE_NOTIFIER=1", "GH_PAGER=cat", "NO_COLOR=1")
}

type rawCheck struct {
	Typename     string    `json:"__typename"`
	Name         string    `json:"name"`
	WorkflowName string    `json:"workflowName"`
	Status       string    `json:"status"`
	Conclusion   string    `json:"conclusion"`
	DetailsURL   string    `json:"detailsUrl"`
	Context      string    `json:"context"`
	State        string    `json:"state"`
	TargetURL    string    `json:"targetUrl"`
	StartedAt    time.Time `json:"startedAt"`
}

type rawPR struct {
	Number    int        `json:"number"`
	URL       string     `json:"url"`
	Title     string     `json:"title"`
	State     string     `json:"state"`
	IsDraft   bool       `json:"isDraft"`
	CrossRepo bool       `json:"isCrossRepository"`
	Rollup    []rawCheck `json:"statusCheckRollup"`
}

// run starts one gh under tag (the execstat label) and classifies its failure; stderr only ever lives here, in memory.
func (g ghRunner) run(ctx context.Context, tag string, args []string) ([]byte, error) {
	if g.paused != nil && g.paused() {
		return nil, errRateLimited
	}
	exe, err := lookCLI("gh", g.bin, g.probe)
	if err != nil {
		return nil, err
	}
	d := g.timeout
	if d == 0 {
		d = ghTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	out, stderr, err := execCapped(ctx, tag, exe, "/", ghEnv(), args, maxStderrLog)
	var ee *exec.ExitError
	var class error
	switch {
	case err == nil:
		return out, nil
	case errors.Is(err, errNoExe):
		return nil, errCLIMissing
	case errors.Is(err, errTimeout):
		class = errProviderTimeout
	case errors.Is(err, context.Canceled):
		return nil, err
	case errors.As(err, &ee):
		low := strings.ToLower(string(stderr))
		switch {
		case ee.ExitCode() == 4, strings.Contains(low, "http 401"):
			class = errCLIUnauthenticated
		case strings.Contains(low, "rate limit"), strings.Contains(low, "abuse detection"), strings.Contains(low, "http 429"):
			class = errRateLimited
		default:
			class = errProviderFailed
		}
	default:
		class = errProviderFailed
	}
	if class == errRateLimited && g.limited != nil {
		g.limited()
	}
	code := -1
	if ee != nil {
		code = ee.ExitCode()
	}
	log.Printf("[gh] %s: %v (exit %d)", strings.TrimPrefix(tag, "gh."), class, code)
	return nil, class
}

// list runs one `gh pr list`.
func (g ghRunner) list(ctx context.Context, owner, repo, branch, state string, limit string) ([]rawPR, error) {
	args := []string{"pr", "list", "--head=" + branch, "--state", state, "--limit", limit, "--json", prFields, "-R", owner + "/" + repo}
	out, err := g.run(ctx, "gh.prlist", args)
	if err != nil {
		return nil, err
	}
	var prs []rawPR
	if json.Unmarshal(out, &prs) != nil {
		log.Printf("[gh] prlist: %v (exit 0)", errProviderFailed)
		return nil, errProviderFailed
	}
	return prs, nil
}

// review finds the newest pull request of branch in owner/repo, from the same repository (a fork's branch of the same name is not
// it), asking for open ones first: one `all` query could miss an older open one after the branch name was reused.
// shortcut: gh cannot ask for one head repository, so forks are dropped after its limit: 30 open (or 10 of any state) newer
// fork pull requests of the same branch name hide ours. Upgrade to a paged query if that is ever seen.
func (g ghRunner) review(ctx context.Context, owner, repo, branch string) (*Review, error) {
	for _, q := range []struct{ state, limit string }{{"open", "30"}, {"all", "10"}} {
		prs, err := g.list(ctx, owner, repo, branch, q.state, q.limit)
		if err != nil {
			return nil, err
		}
		var best *rawPR
		for i := range prs {
			if !prs[i].CrossRepo && (best == nil || prs[i].Number > best.Number) {
				best = &prs[i]
			}
		}
		if best != nil {
			return &Review{Provider: "github", PR: &PR{Number: best.Number, URL: httpsOnly(best.URL), Title: best.Title, State: strings.ToLower(best.State), Draft: best.IsDraft},
				Checks: summarize(best.Rollup)}, nil
		}
	}
	return &Review{Provider: "github"}, nil
}

func httpsOnly(u string) string {
	if strings.HasPrefix(u, "https://") {
		return u
	}
	return ""
}

// summarize counts the latest run of each check (a rerun leaves the old one behind).
func summarize(in []rawCheck) *Checks {
	type key struct{ kind, wf, name string } // a status and an app's check run may share a name: they are two checks
	latest := map[key]rawCheck{}
	var order []key
	for _, c := range in {
		k := key{c.Typename, c.WorkflowName, c.Name}
		if c.Typename == "StatusContext" {
			k.wf, k.name = "", c.Context
		}
		if old, ok := latest[k]; !ok {
			order = append(order, k)
			latest[k] = c
		} else if c.StartedAt.After(old.StartedAt) {
			latest[k] = c
		}
	}
	cs := &Checks{Failing: []FailedCheck{}}
	for _, k := range order {
		c := latest[k]
		name, url, verdict := k.name, c.DetailsURL, ""
		if c.Typename == "StatusContext" {
			url = c.TargetURL
			switch c.State {
			case "SUCCESS":
				verdict = "passed"
			case "PENDING", "EXPECTED":
				verdict = "pending"
			default:
				verdict = "failed"
			}
		} else {
			switch {
			case c.Status != "COMPLETED":
				verdict = "pending"
			case c.Conclusion == "SUCCESS":
				verdict = "passed"
			case c.Conclusion == "NEUTRAL", c.Conclusion == "SKIPPED":
			default:
				verdict = "failed"
			}
			if k.wf != "" {
				name = k.wf + " / " + name
			}
		}
		switch verdict {
		case "passed":
			cs.Passed++
		case "pending":
			cs.Pending++
		case "failed":
			cs.Failed++
			if len(cs.Failing) < maxFailing {
				if r := []rune(name); len(r) > maxNameRune {
					name = string(r[:maxNameRune])
				}
				cs.Failing = append(cs.Failing, FailedCheck{Name: name, URL: httpsOnly(url)})
			}
		}
	}
	return cs
}
