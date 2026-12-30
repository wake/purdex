// Package loopback is the daemon's tunnel into its own host's loopback, so the Mac App can reach a development server there
// (docs/specs/2026-12-30-browser-dev-sites-spec.md §3.5). It is a trust boundary: the admin token only, 127.0.0.1 / ::1
// only, a port and nothing else from the request.
package loopback

import (
	"context"
	"net"
	"net/http"
	"sync"

	"github.com/wake/purdex/internal/core"
)

// Module serves GET /api/loopback/{port}. An http.Server's Shutdown does not know about hijacked connections, so the
// module keeps every tunnel and Stop ends them.
type Module struct {
	mu       sync.Mutex // guards tunnels, stopping and every tunnel's conns
	tunnels  map[*tunnel]struct{}
	stopping bool
	wg       sync.WaitGroup // one per entry of tunnels
	dial     func(ctx context.Context, network, addr string) (net.Conn, error)
}

// tunnel is one taken place, from before the dial until its handler returns.
type tunnel struct {
	cancel context.CancelFunc
	conns  []net.Conn
}

func New() *Module {
	return &Module{tunnels: map[*tunnel]struct{}{}, dial: (&net.Dialer{}).DialContext}
}

func (m *Module) Name() string                { return "loopback" }
func (m *Module) Dependencies() []string      { return nil }
func (m *Module) Init(*core.Core) error       { return nil }
func (m *Module) Start(context.Context) error { return nil }

func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/loopback/{port}", m.handle)
}

// Stop refuses new tunnels, ends the open and the half-open ones, and waits for their handlers as long as ctx allows.
func (m *Module) Stop(ctx context.Context) error {
	m.mu.Lock()
	m.stopping = true
	for t := range m.tunnels {
		t.cancel()
		for _, c := range t.conns {
			_ = c.Close()
		}
	}
	m.mu.Unlock()
	done := make(chan struct{})
	go func() { m.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
