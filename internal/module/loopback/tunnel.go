package loopback

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/middleware"
)

const (
	maxTunnels  = 128
	dialTimeout = 5 * time.Second
	protocol    = "pdx-loopback"
	switching   = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + protocol + "\r\n\r\n"
)

// handle checks in the order of the plan's table; from the port on, each request leaves one log line (port and result).
func (m *Module) handle(w http.ResponseWriter, r *http.Request) {
	if !isAdmin(r.Context()) {
		httpx.WriteError(w, http.StatusForbidden, "admin_only", "")
		return
	}
	if r.Method != http.MethodGet || !isUpgrade(r.Header) { // a GET route also takes HEAD
		httpx.WriteError(w, http.StatusUpgradeRequired, "upgrade_required", "")
		return
	}
	port := r.PathValue("port")
	// The round trip refuses "+80" and "080".
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		httpx.WriteError(w, http.StatusBadRequest, "invalid_port", "")
		return
	}
	var result string
	defer func() { log.Printf("loopback: port=%s result=%s", port, result) }()
	if isOwnPort(r.Context(), port) {
		result = "own_port"
		httpx.WriteError(w, http.StatusForbidden, result, "")
		return
	}
	ctx, t, ok := m.reserve(r.Context())
	if !ok {
		result = "tunnel_busy"
		httpx.WriteError(w, http.StatusServiceUnavailable, result, "")
		return
	}
	defer m.release(t)
	result = m.run(ctx, w, t, port)
}

// isAdmin is the admin token and nothing else: no device, ticket of nobody, or host principal.
func isAdmin(ctx context.Context) bool {
	if _, isDevice := devices.PrincipalFrom(ctx); isDevice || !devices.IsAdmin(ctx) {
		return false
	}
	p, ok := middleware.PrincipalFrom(ctx)
	return !ok || p.Kind == middleware.PrincipalAdmin
}

// isUpgrade wants exactly one Upgrade value. A request that also asked for "websocket" could have got here on a one-time
// ticket (the outer layer takes those for WebSocket handshakes), and a ticket must not open a tunnel.
func isUpgrade(h http.Header) bool {
	if u := h.Values("Upgrade"); len(u) != 1 || !strings.EqualFold(u[0], protocol) {
		return false
	}
	for _, v := range h.Values("Connection") {
		for _, token := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
				return true
			}
		}
	}
	return false
}

// isOwnPort: dialling the port the request came in on would reach this daemon from loopback, past its IP allow-list. An
// unknown local address counts as own.
func isOwnPort(ctx context.Context, port string) bool {
	addr, ok := ctx.Value(http.LocalAddrContextKey).(net.Addr)
	if !ok {
		return true
	}
	_, own, err := net.SplitHostPort(addr.String())
	return err != nil || own == port
}

// reserve takes one of the places, unless all are taken or the module is stopping.
func (m *Module) reserve(parent context.Context) (context.Context, *tunnel, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopping || len(m.tunnels) >= maxTunnels {
		return nil, nil, false
	}
	ctx, cancel := context.WithCancel(parent)
	t := &tunnel{cancel: cancel}
	m.tunnels[t] = struct{}{}
	m.wg.Add(1)
	return ctx, t, true
}

func (m *Module) release(t *tunnel) {
	t.cancel()
	m.mu.Lock()
	delete(m.tunnels, t)
	m.mu.Unlock()
	m.wg.Done()
}

// hold hands c to Stop. False means Stop has already passed: the caller ends the tunnel itself.
func (m *Module) hold(t *tunnel, c net.Conn) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopping {
		return false
	}
	t.conns = append(t.conns, c)
	return true
}

// run dials, upgrades and copies until either direction ends. It returns the result code for the log; every connection it
// opened or took is closed when it returns.
func (m *Module) run(ctx context.Context, w http.ResponseWriter, t *tunnel, port string) string {
	up, err := m.dialLoopback(ctx, port)
	if err == nil {
		defer up.Close()
	}
	if ctx.Err() != nil || (err == nil && !m.hold(t, up)) { // stopping (or the client has gone)
		httpx.WriteError(w, http.StatusServiceUnavailable, "tunnel_busy", "")
		return "tunnel_busy"
	}
	if err != nil {
		httpx.WriteError(w, http.StatusBadGateway, "port_closed", "")
		return "port_closed"
	}
	conn, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "hijack_failed", "")
		return "hijack_failed"
	}
	defer conn.Close()
	if !m.hold(t, conn) {
		return "tunnel_busy"
	}
	_ = conn.SetDeadline(time.Time{})
	if _, err := io.WriteString(conn, switching); err != nil {
		return "upgrade_failed"
	}
	done := make(chan struct{}, 2)
	copyTo := func(dst io.Writer, src io.Reader) {
		_, _ = io.Copy(dst, src) // returns once what it read is written
		done <- struct{}{}
	}
	go copyTo(up, rw.Reader) // rw.Reader holds what the client sent before the 101
	go copyTo(conn, up)
	<-done
	_ = conn.Close()
	_ = up.Close()
	<-done
	return "closed"
}

// dialLoopback tries 127.0.0.1, then ::1 when that refuses (Node's "localhost" may be ::1 only). Literal addresses only:
// no name is resolved.
func (m *Module) dialLoopback(ctx context.Context, port string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	c, err := m.dial(ctx, "tcp4", "127.0.0.1:"+port)
	if errors.Is(err, syscall.ECONNREFUSED) {
		c, err = m.dial(ctx, "tcp6", "[::1]:"+port)
	}
	return c, err
}
