package git

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strings"
)

// errNoRemote: origin is missing or is not an owner/repo address. The address itself never goes into an error or a log: it may carry a token.
var errNoRemote = errors.New("git: no usable origin")

var nameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]*$`)

// parseRemote takes the host, owner and repo out of an origin address and nothing else (userinfo is dropped); exactly two path segments.
func parseRemote(raw string) (host, owner, repo string, ok bool) {
	var path string
	if i := strings.Index(raw, "://"); i >= 0 {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "ssh" && u.Scheme != "https") {
			return "", "", "", false
		}
		host, path = u.Hostname(), u.Path
	} else {
		h, p, found := strings.Cut(raw, ":")
		if i := strings.LastIndex(h, "@"); i >= 0 {
			h = h[i+1:]
		}
		if !found || h == "" || strings.Contains(h, "/") {
			return "", "", "", false
		}
		host, path = h, p
	}
	parts := strings.Split(strings.TrimSuffix(strings.Trim(path, "/"), ".git"), "/")
	if host == "" || len(parts) != 2 || !nameRe.MatchString(parts[0]) || !nameRe.MatchString(parts[1]) {
		return "", "", "", false
	}
	return strings.ToLower(host), parts[0], parts[1], true
}

// remoteInfo is origin and the checked-out branch ("" when detached).
type remoteInfo struct{ host, owner, repo, branch string }

// remote reads origin through `remote get-url` (it applies insteadOf, config --get does not) and the branch from HEAD.
func (r runner) remote(ctx context.Context, rp *repo) (remoteInfo, error) {
	out, err := r.run(ctx, tagRemote, rp.root, rp.env, "remote", "get-url", "origin")
	var ge *gitError
	if errors.As(err, &ge) {
		return remoteInfo{}, errNoRemote
	}
	if err != nil {
		return remoteInfo{}, err
	}
	var ri remoteInfo
	var ok bool
	if ri.host, ri.owner, ri.repo, ok = parseRemote(strings.TrimSpace(string(out))); !ok {
		return remoteInfo{}, errNoRemote
	}
	out, err = r.run(ctx, "symref", rp.root, rp.env, "symbolic-ref", "--short", "-q", "HEAD")
	if errors.As(err, &ge) && ge.exit == 1 { // detached
		return ri, nil
	}
	if err != nil {
		return remoteInfo{}, err
	}
	ri.branch = strings.TrimSpace(string(out))
	return ri, nil
}
