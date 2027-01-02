package git

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	teaTimeout     = 15 * time.Second
	teaReviewTotal = 20 * time.Second // one pull request lookup, from when it holds its slot
	maxTeaStderr   = 16 << 10         // the response headers, which come in no order
)

// teaRunner starts the tea CLI, Gitea's; bin is the executable (empty: PATH, then probe), probe a field for tests.
type teaRunner struct {
	bin   string
	probe []string
	now   func() time.Time
	// timeout is one call's limit (empty: 15 seconds), total one pull request lookup's (empty: 20 seconds), feedbackTotal one
	// feedback's (empty: 30 seconds).
	timeout, total, feedbackTotal time.Duration
	// admit, when set, is asked before every `tea api`; limited is told at once that a server answered 429.
	admit   func(server string) error
	limited func(server string, d time.Duration)

	mu         sync.Mutex // the login list: one read at a time, kept for teaLoginTTL
	logins     []knownLogin
	loginsTill time.Time
}

// teaEnv is gh's clean environment without tea's own variables: it would take a login from them.
func teaEnv() []string {
	var env []string
	for _, kv := range ghEnv() {
		if !strings.HasPrefix(kv, "GITEA_") {
			env = append(env, kv)
		}
	}
	return env
}

var (
	statusLineRe = regexp.MustCompile(`(?m)^HTTP/[0-9.]+ ([0-9]{3})\b`)
	retryAfterRe = regexp.MustCompile(`(?mi)^retry-after:([^\n]*)\n`) // a line the stderr limit cut has no newline: as if absent
	shaRe        = regexp.MustCompile(`^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$`)
)

// get runs one `tea api` GET of path and decodes its body into out. tea exits 0 whatever the HTTP status, so the status is read
// from the response headers -i puts on stderr; those may hold cookies and never leave this function. The address is given whole:
// tea refuses it when the login of that name has been pointed at another host since the list was read.
func (t *teaRunner) get(ctx context.Context, login teaLogin, tag, path string, out any) error {
	switch err := ctx.Err(); { // the lookup's time is up: nothing further starts
	case errors.Is(err, context.DeadlineExceeded):
		return errProviderTimeout
	case err != nil:
		return err
	}
	exe, err := lookCLI("tea", t.bin, t.probe)
	if err != nil {
		return errRemoteUnsupported
	}
	if t.admit != nil {
		if err := t.admit(login.base); err != nil {
			return err
		}
	}
	cctx, cancel := context.WithTimeout(ctx, orDefault(t.timeout, teaTimeout))
	defer cancel()
	body, stderr, err := execCapped(cctx, tag, exe, "/", teaEnv(), []string{"api", "-i", "--login", login.name, login.url + "/api/v1/" + path}, maxTeaStderr)
	status, headers := 0, ""
	if m := statusLineRe.FindAllSubmatchIndex(stderr, -1); m != nil {
		last := m[len(m)-1]
		status, _ = strconv.Atoi(string(stderr[last[2]:last[3]]))
		headers = string(stderr[last[0]:])
	}
	var ee *exec.ExitError
	var class error
	switch {
	case errors.Is(err, errNoExe):
		return errRemoteUnsupported
	case errors.Is(err, context.Canceled):
		return err
	case status == http.StatusTooManyRequests: // before a timeout, the exit code, the body and its size
		class = errRateLimited
		if t.limited != nil {
			t.limited(login.base, t.retryAfter(headers))
		}
	case errors.Is(err, errTimeout):
		class = errProviderTimeout
	case status == http.StatusUnauthorized:
		class = errCLIUnauthenticated
	case err != nil, status != http.StatusOK, json.Unmarshal(body, out) != nil:
		class = errProviderFailed
	default:
		return nil
	}
	code := 0
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	}
	logTea(tag, class, status, code)
	return class
}

func logTea(tag string, class error, status, exit int) {
	log.Printf("[tea] %s: %v (status %d, exit %d)", strings.TrimPrefix(tag, "tea."), class, status, exit)
}

// retryAfter is the pause a 429 asks for, in seconds or as a date, held between a minute and an hour; 15 minutes when it says nothing.
func (t *teaRunner) retryAfter(headers string) time.Duration {
	m := retryAfterRe.FindStringSubmatch(headers)
	if m == nil {
		return rateBackoff
	}
	v := strings.TrimSpace(m[1])
	var d time.Duration
	if n, err := strconv.ParseUint(v, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		d = time.Duration(min(n, 3600)) * time.Second
	} else if at, err := http.ParseTime(v); err == nil {
		d = at.Sub(t.now())
	} else {
		return rateBackoff
	}
	return min(max(d, time.Minute), time.Hour)
}

func orDefault(d, def time.Duration) time.Duration {
	if d == 0 {
		return def
	}
	return d
}

type giteaPull struct {
	Number int    `json:"number"`
	URL    string `json:"html_url"`
	Title  string `json:"title"`
	State  string `json:"state"`
	Merged bool   `json:"merged"`
	Draft  bool   `json:"draft"`
	Head   struct {
		Ref    string `json:"ref"`
		SHA    string `json:"sha"`
		RepoID int64  `json:"repo_id"`
	} `json:"head"`
	Base struct {
		RepoID int64 `json:"repo_id"`
	} `json:"base"`
}

type giteaStatus struct {
	TotalCount *int `json:"total_count"` // nil: not a status answer
	Statuses   []struct {
		Status    string `json:"status"`
		Context   string `json:"context"`
		TargetURL string `json:"target_url"`
	} `json:"statuses"`
}

// review finds the newest pull request of branch from owner/repo itself, open ones first, and the checks of its head commit.
// Every branch is compared here: older servers (28.4.0) ignore the head filter.
// shortcut: without that filter only the 50 newest open and the 50 last updated are seen, and of the checks the first 50; page
// through them if a server that old has more.
func (t *teaRunner) review(ctx context.Context, login teaLogin, owner, repo, branch string) (*Review, error) {
	ctx, cancel := context.WithTimeout(ctx, orDefault(t.total, teaReviewTotal))
	defer cancel()
	root := "repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo)
	var best *giteaPull
	for _, q := range []string{"state=open", "state=all&sort=recentupdate"} {
		var prs []giteaPull
		if err := t.get(ctx, login, "tea.pulls", root+"/pulls?"+q+"&limit=50&head="+url.QueryEscape(branch), &prs); err != nil {
			return nil, err
		}
		if prs == nil { // `null` decodes without an error and is not a list
			logTea("tea.pulls", errProviderFailed, http.StatusOK, 0)
			return nil, errProviderFailed
		}
		for i := range prs {
			p := &prs[i]
			if p.Number > 0 && p.Head.Ref == branch && p.Head.RepoID != 0 && p.Head.RepoID == p.Base.RepoID && (best == nil || p.Number > best.Number) {
				best = p
			}
		}
		if best != nil {
			break
		}
	}
	if best == nil {
		return &Review{Provider: "gitea"}, nil
	}
	if !shaRe.MatchString(best.Head.SHA) {
		logTea("tea.pulls", errProviderFailed, http.StatusOK, 0)
		return nil, errProviderFailed
	}
	var st *giteaStatus
	if err := t.get(ctx, login, "tea.status", root+"/commits/"+best.Head.SHA+"/status?limit=50", &st); err != nil {
		return nil, err
	}
	if st == nil || st.TotalCount == nil {
		logTea("tea.status", errProviderFailed, http.StatusOK, 0)
		return nil, errProviderFailed
	}
	state := "merged"
	if !best.Merged {
		state, _ = clean(strings.ToLower(best.State), 20, 1)
	}
	title, _ := clean(best.Title, maxPath, 1)
	return &Review{Provider: "gitea", PR: &PR{Number: best.Number, URL: cleanURL(best.URL), Title: title, State: state, Draft: best.Draft},
		Checks: giteaChecks(login, st)}, nil
}

// giteaChecks counts a commit's statuses (the server already keeps only the latest of each context); nil when it has none,
// whatever the combined state says.
func giteaChecks(login teaLogin, st *giteaStatus) *Checks {
	if *st.TotalCount == 0 || len(st.Statuses) == 0 {
		return nil
	}
	cs := &Checks{Failing: []FailedCheck{}}
	for _, s := range st.Statuses {
		switch s.Status {
		case "success":
			cs.Passed++
		case "pending", "running":
			cs.Pending++
		case "failure", "error", "warning": // Gitea's own combined state counts a warning as a failure
			cs.Failed++
			if len(cs.Failing) < maxFailing {
				name, _ := clean(s.Context, maxPath, 1)
				if r := []rune(name); len(r) > maxNameRune {
					name = string(r[:maxNameRune])
				}
				cs.Failing = append(cs.Failing, FailedCheck{Name: name, URL: giteaLink(login, s.TargetURL)})
			}
		}
	}
	return cs
}

// giteaLink makes a status's link absolute (Gitea Actions gives a path, which goes to the login's host).
func giteaLink(login teaLogin, link string) string {
	if strings.HasPrefix(link, "/") && !strings.HasPrefix(link, "//") {
		base, err := url.Parse(login.base)
		if err != nil {
			return ""
		}
		link = "https://" + base.Host + link
	}
	return cleanURL(link)
}
