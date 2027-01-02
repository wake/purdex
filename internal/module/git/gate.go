package git

import (
	"sync"
	"time"
)

const (
	githubServer = "github.com"
	teaPerMinute = 12 // `tea api` starts per Gitea server in any 60 seconds: a burst of 178 requests in 73 s got a 429
)

// gate is the one place that says whether a server may be asked now: its pause after a rate limit and, where there is one,
// its allowance per minute. In memory only.
type gate struct {
	mu      sync.Mutex
	now     func() time.Time
	servers map[string]*serverGate
}

type serverGate struct {
	until  time.Time   // paused before this
	starts []time.Time // of the last minute, oldest first
}

// admit says yes and counts one start, or errRateLimited: server is paused, or has had perMinute (0: no limit, nothing counted)
// starts in the last 60 seconds. The latter starts no pause.
func (g *gate) admit(server string, perMinute int) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.sweep()
	s := g.servers[server]
	if s != nil && (now.Before(s.until) || perMinute > 0 && len(s.starts) >= perMinute) {
		return errRateLimited
	}
	if perMinute > 0 {
		s = g.server(server)
		s.starts = append(s.starts, now)
	}
	return nil
}

// limited pauses server for d from now; a later end is never brought forward. GitHub's fixed pause is not pushed back either by
// another gh that was already running.
func (g *gate) limited(server string, d time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.sweep()
	s := g.server(server)
	if server == githubServer && now.Before(s.until) {
		return
	}
	if until := now.Add(d); until.After(s.until) {
		s.until = until
	}
}

func (g *gate) server(name string) *serverGate {
	s := g.servers[name]
	if s == nil {
		if g.servers == nil {
			g.servers = map[string]*serverGate{}
		}
		s = &serverGate{}
		g.servers[name] = s
	}
	return s
}

// sweep drops what is over and returns the time. Called with g.mu held.
func (g *gate) sweep() time.Time {
	now := g.now()
	for name, s := range g.servers {
		for len(s.starts) > 0 && now.Sub(s.starts[0]) >= time.Minute {
			s.starts = s.starts[1:]
		}
		if len(s.starts) == 0 && !now.Before(s.until) {
			delete(g.servers, name)
		}
	}
	return now
}
