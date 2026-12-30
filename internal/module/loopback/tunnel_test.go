package loopback

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
)

// served is the module behind a real HTTP server (a recorder cannot be hijacked) with the admin mark on every request.
// wrap, when set, replaces the writer the handler sees.
func served(t *testing.T, m *Module, wrap func(http.ResponseWriter) http.ResponseWriter, cfg ...func(*http.Server)) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if wrap != nil {
			w = wrap(w)
		}
		mux.ServeHTTP(w, r.WithContext(devices.WithAdmin(r.Context())))
	}))
	for _, f := range cfg {
		f(srv.Config)
	}
	srv.Start()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		assert.NoError(t, m.Stop(ctx))
		srv.Close()
	})
	return srv
}

type client struct {
	net.Conn
	br     *bufio.Reader
	status int
	body   string
}

func (c *client) Read(p []byte) (int, error) { return c.br.Read(p) }

// open sends the upgrade request for port, with early appended to the same write, and reads the answer's head.
func open(t *testing.T, srv *httptest.Server, port, early string) *client {
	t.Helper()
	c := send(t, srv, port, early)
	c.answer(t)
	return c
}

func send(t *testing.T, srv *httptest.Server, port, early string) *client {
	t.Helper()
	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	require.NoError(t, conn.SetDeadline(time.Now().Add(20*time.Second)))
	_, err = io.WriteString(conn, "GET /api/loopback/"+port+" HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: pdx-loopback\r\n\r\n"+early)
	require.NoError(t, err)
	return &client{Conn: conn, br: bufio.NewReader(conn)}
}

func (c *client) answer(t *testing.T) {
	t.Helper()
	resp, err := http.ReadResponse(c.br, nil)
	require.NoError(t, err)
	c.status = resp.StatusCode
	if c.status != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(resp.Body)
		c.body = string(b)
	}
}

// eof asserts the other side ended the stream (a reset counts: it is ended all the same).
func eof(t *testing.T, r io.Reader) {
	t.Helper()
	_, err := io.Copy(io.Discard, r)
	if err != nil {
		assert.ErrorIs(t, err, syscall.ECONNRESET)
	}
}

// upstream is a fake dev server on a random port of addr; every accepted connection is sent on the channel.
func upstream(t *testing.T, addr string) (string, chan net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	require.NoError(t, err)
	ch := make(chan net.Conn, 512)
	done := make(chan struct{})
	var accepted []net.Conn
	go func() {
		defer close(done)
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.SetDeadline(time.Now().Add(20 * time.Second))
			accepted = append(accepted, c)
			ch <- c
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		<-done
		for _, c := range accepted {
			_ = c.Close()
		}
	})
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	return port, ch
}

func needIPv6(t *testing.T) {
	t.Helper()
	ln, err := net.Listen("tcp", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 loopback here: ", err)
	}
	_ = ln.Close()
}

func closedPort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	require.NoError(t, ln.Close())
	return port
}

func (m *Module) state() (n int, stopping bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.tunnels), m.stopping
}

func drained(t *testing.T, m *Module) {
	t.Helper()
	require.Eventually(t, func() bool { n, _ := m.state(); return n == 0 }, 5*time.Second, time.Millisecond)
}

// stopAsync starts Stop and returns once it has marked the module as stopping.
func stopAsync(t *testing.T, m *Module) chan error {
	t.Helper()
	ch := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ch <- m.Stop(ctx)
	}()
	require.Eventually(t, func() bool { _, s := m.state(); return s }, 5*time.Second, time.Millisecond)
	return ch
}

func direct(ctx context.Context, header http.Header, port string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	New().RegisterRoutes(mux)
	req := httptest.NewRequest("GET", "/api/loopback/"+port, nil).WithContext(ctx)
	req.Header = header
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func upgradeHeader() http.Header {
	return http.Header{"Connection": {"Upgrade"}, "Upgrade": {"pdx-loopback"}}
}

func adminCtx() context.Context {
	return context.WithValue(devices.WithAdmin(context.Background()), http.LocalAddrContextKey,
		net.Addr(&net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 7860}))
}

func TestTunnel_AdminOnly(t *testing.T) {
	for name, ctx := range map[string]context.Context{
		"nobody":      context.Background(),
		"device":      devices.WithPrincipal(context.Background(), devices.Principal{ID: "d_aaaaaaaaaaaa"}),
		"admin+devic": devices.WithPrincipal(adminCtx(), devices.Principal{ID: "d_aaaaaaaaaaaa"}),
		"peer host":   middleware.WithPrincipal(adminCtx(), middleware.Principal{Kind: middleware.PrincipalHost}),
	} {
		rec := direct(ctx, upgradeHeader(), "80")
		assert.Equal(t, http.StatusForbidden, rec.Code, name)
		assert.Contains(t, rec.Body.String(), "admin_only", name)
	}
}

func TestTunnel_UpgradeRequired(t *testing.T) {
	for name, h := range map[string]http.Header{
		"none":          {},
		"no connection": {"Upgrade": {"pdx-loopback"}},
		"no upgrade":    {"Connection": {"Upgrade"}},
		"websocket":     {"Connection": {"Upgrade"}, "Upgrade": {"websocket"}},
		"two upgrades":  {"Connection": {"Upgrade"}, "Upgrade": {"pdx-loopback", "websocket"}},
	} {
		rec := direct(adminCtx(), h, "80")
		assert.Equal(t, http.StatusUpgradeRequired, rec.Code, name)
		assert.Contains(t, rec.Body.String(), "upgrade_required", name)
	}
}

// ServeMux sends HEAD to a GET route.
func TestTunnel_HeadIsRefused(t *testing.T) {
	mux := http.NewServeMux()
	New().RegisterRoutes(mux)
	req := httptest.NewRequest("HEAD", "/api/loopback/80", nil).WithContext(adminCtx())
	req.Header = upgradeHeader()
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusUpgradeRequired, rec.Code)
}

func TestTunnel_InvalidPort(t *testing.T) {
	for _, p := range []string{"0", "65536", "-1", "+80", "080", "0x50", "80a", "%2080", "99999999999999999999"} {
		rec := direct(adminCtx(), upgradeHeader(), p)
		assert.Equal(t, http.StatusBadRequest, rec.Code, p)
		assert.Contains(t, rec.Body.String(), "invalid_port", p)
	}
}

func TestTunnel_OwnPort(t *testing.T) {
	m := New()
	srv := served(t, m, nil)
	_, own, _ := net.SplitHostPort(srv.Listener.Addr().String())
	c := open(t, srv, own, "")
	assert.Equal(t, http.StatusForbidden, c.status)
	assert.Contains(t, c.body, "own_port")

	rec := direct(devices.WithAdmin(context.Background()), upgradeHeader(), "80") // no local address at all
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Contains(t, rec.Body.String(), "own_port")
}

func TestTunnel_PortClosed(t *testing.T) {
	m := New()
	c := open(t, served(t, m, nil), closedPort(t), "")
	assert.Equal(t, http.StatusBadGateway, c.status)
	assert.Contains(t, c.body, "port_closed")
	drained(t, m)
}

func TestTunnel_DialsIPv6OnlyWhenIPv4Refuses(t *testing.T) {
	for err, want := range map[error]int{syscall.ECONNREFUSED: 2, context.DeadlineExceeded: 1} {
		m := New()
		var dialled []string
		m.dial = func(_ context.Context, network, addr string) (net.Conn, error) {
			dialled = append(dialled, network+" "+addr)
			return nil, &net.OpError{Op: "dial", Err: err}
		}
		c := open(t, served(t, m, nil), "81", "")
		assert.Equal(t, http.StatusBadGateway, c.status)
		assert.Equal(t, []string{"tcp4 127.0.0.1:81", "tcp6 [::1]:81"}[:want], dialled)
	}
}

func TestTunnel_IPv6OnlyServer(t *testing.T) {
	needIPv6(t)
	port, accepted := upstream(t, "[::1]:0")
	c := open(t, served(t, New(), nil), port, "")
	require.Equal(t, http.StatusSwitchingProtocols, c.status)
	assert.True(t, strings.HasPrefix((<-accepted).LocalAddr().String(), "[::1]:"))
}

func TestTunnel_PrefersIPv4(t *testing.T) {
	needIPv6(t)
	port, four := upstream(t, "127.0.0.1:0")
	_, six := upstream(t, "[::1]:"+port)
	c := open(t, served(t, New(), nil), port, "")
	require.Equal(t, http.StatusSwitchingProtocols, c.status)
	select {
	case <-four:
	case <-six:
		t.Fatal("dialled ::1 while 127.0.0.1 was listening")
	case <-time.After(5 * time.Second):
		t.Fatal("no connection")
	}
}

// Both directions at once, 1 MiB each, the client's first bytes in the same write as the request (before the 101).
func TestTunnel_CopiesBothWaysIncludingEarlyBytes(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	srv := served(t, m, nil)
	up, down := make([]byte, 1<<20), make([]byte, 1<<20)
	_, _ = rand.Read(up)
	_, _ = rand.Read(down)
	const early = 1024
	c := send(t, srv, port, string(up[:early]))
	got := make(chan [32]byte, 1)
	go func() {
		s := <-accepted
		go func() { _, _ = s.Write(down) }()
		buf := make([]byte, len(up))
		_, _ = io.ReadFull(s, buf)
		got <- sha256.Sum256(buf)
	}()
	c.answer(t)
	require.Equal(t, http.StatusSwitchingProtocols, c.status)
	go func() { _, _ = c.Write(up[early:]) }()
	buf := make([]byte, len(down))
	_, err := io.ReadFull(c, buf)
	require.NoError(t, err)
	assert.Equal(t, sha256.Sum256(down), sha256.Sum256(buf))
	assert.Equal(t, sha256.Sum256(up), <-got)
}

func TestTunnel_OneSideClosingEndsTheOther(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	srv := served(t, m, nil)

	c := open(t, srv, port, "")
	s := <-accepted
	_, _ = io.WriteString(s, "bye")
	require.NoError(t, s.Close())
	b, err := io.ReadAll(c)
	require.NoError(t, err)
	assert.Equal(t, "bye", string(b), "what the server had written arrives before the end")

	c = open(t, srv, port, "")
	s = <-accepted
	_, _ = io.WriteString(c, "bye")
	require.NoError(t, c.Close())
	b, err = io.ReadAll(s)
	require.NoError(t, err)
	assert.Equal(t, "bye", string(b))
	drained(t, m)
}

func TestTunnel_Limit(t *testing.T) {
	port, _ := upstream(t, "127.0.0.1:0")
	m := New()
	srv := served(t, m, nil)
	closed := closedPort(t)
	for range 200 { // a failed dial gives its place back
		c := open(t, srv, closed, "")
		require.Equal(t, http.StatusBadGateway, c.status)
		_ = c.Close()
	}
	var held []*client
	for range 128 {
		c := open(t, srv, port, "")
		require.Equal(t, http.StatusSwitchingProtocols, c.status)
		held = append(held, c)
	}
	over := open(t, srv, port, "")
	assert.Equal(t, http.StatusServiceUnavailable, over.status)
	assert.Contains(t, over.body, "tunnel_busy")

	require.NoError(t, held[0].Close())
	require.Eventually(t, func() bool { n, _ := m.state(); return n == 127 }, 5*time.Second, time.Millisecond)
	assert.Equal(t, http.StatusSwitchingProtocols, open(t, srv, port, "").status)
}

func TestTunnel_Stop(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	srv := served(t, m, nil)
	a, b := open(t, srv, port, ""), open(t, srv, port, "")
	sa, sb := <-accepted, <-accepted
	require.NoError(t, <-stopAsync(t, m)) // nil: every handler and copy goroutine has ended
	for _, r := range []io.Reader{a, b, sa, sb} {
		eof(t, r)
	}
	n, _ := m.state()
	assert.Zero(t, n)
	m.mu.Lock()
	m.dial = func(context.Context, string, string) (net.Conn, error) {
		t.Error("dialled after Stop")
		return nil, syscall.ECONNREFUSED
	}
	m.mu.Unlock()
	after := open(t, srv, port, "")
	assert.Equal(t, http.StatusServiceUnavailable, after.status)
	assert.Contains(t, after.body, "tunnel_busy")
}

func TestTunnel_StopWhileDialling(t *testing.T) {
	m := New()
	entered := make(chan struct{})
	m.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
		close(entered)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	c := send(t, served(t, m, nil), "81", "")
	<-entered
	require.NoError(t, <-stopAsync(t, m))
	c.answer(t)
	assert.Equal(t, http.StatusServiceUnavailable, c.status)
	n, _ := m.state()
	assert.Zero(t, n)
}

func TestTunnel_StopAfterDialBeforeHijack(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	entered, release := make(chan struct{}), make(chan struct{})
	real := m.dial
	m.dial = func(_ context.Context, network, addr string) (net.Conn, error) {
		conn, err := real(context.Background(), network, addr) // connects although Stop cancels meanwhile
		close(entered)
		<-release
		return conn, err
	}
	c := send(t, served(t, m, nil), port, "")
	<-entered
	stopped := stopAsync(t, m)
	close(release)
	require.NoError(t, <-stopped)
	c.answer(t)
	assert.Equal(t, http.StatusServiceUnavailable, c.status)
	eof(t, <-accepted)
	n, _ := m.state()
	assert.Zero(t, n)
}

// hijackWriter runs before in front of the real hijack and may replace the connection it gives.
type hijackWriter struct {
	http.ResponseWriter
	before func()
	wrap   func(net.Conn) net.Conn
}

func (h hijackWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h.before != nil {
		h.before()
	}
	conn, rw, err := h.ResponseWriter.(http.Hijacker).Hijack()
	if err == nil && h.wrap != nil {
		conn = h.wrap(conn)
	}
	return conn, rw, err
}

// A writer that cannot be hijacked: answered, and the dialled connection and the place are given back.
func TestTunnel_HijackFails(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	c := open(t, served(t, m, func(w http.ResponseWriter) http.ResponseWriter {
		return struct{ http.ResponseWriter }{w}
	}), port, "")
	assert.Equal(t, http.StatusInternalServerError, c.status)
	assert.Contains(t, c.body, "hijack_failed")
	eof(t, <-accepted)
	drained(t, m)
}

func TestTunnel_StopDuringHijack(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	entered, release := make(chan struct{}), make(chan struct{})
	c := send(t, served(t, m, func(w http.ResponseWriter) http.ResponseWriter {
		return hijackWriter{ResponseWriter: w, before: func() { close(entered); <-release }}
	}), port, "")
	<-entered
	stopped := stopAsync(t, m)
	close(release)
	require.NoError(t, <-stopped)
	b, _ := io.ReadAll(c)
	assert.Empty(t, b, "no 101 once stopping")
	eof(t, <-accepted)
	n, _ := m.state()
	assert.Zero(t, n)
}

type brokenWrite struct{ net.Conn }

func (brokenWrite) Write([]byte) (int, error) { return 0, errors.New("broken") }

func TestTunnel_UpgradeAnswerCannotBeWritten(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	c := send(t, served(t, m, func(w http.ResponseWriter) http.ResponseWriter {
		return hijackWriter{ResponseWriter: w, wrap: func(c net.Conn) net.Conn { return brokenWrite{c} }}
	}), port, "")
	b, _ := io.ReadAll(c)
	assert.Empty(t, b)
	eof(t, <-accepted)
	drained(t, m)
}

// stuckWrite writes nothing until it is closed.
type stuckWrite struct {
	net.Conn
	entered, closed chan struct{}
	once            *sync.Once
}

func (s stuckWrite) Write([]byte) (int, error) {
	close(s.entered)
	<-s.closed
	return 0, net.ErrClosed
}

func (s stuckWrite) Close() error {
	s.once.Do(func() { close(s.closed) })
	return s.Conn.Close()
}

func TestTunnel_StopWhileWritingTheUpgradeAnswer(t *testing.T) {
	port, accepted := upstream(t, "127.0.0.1:0")
	m := New()
	entered := make(chan struct{})
	c := send(t, served(t, m, func(w http.ResponseWriter) http.ResponseWriter {
		return hijackWriter{ResponseWriter: w, wrap: func(c net.Conn) net.Conn {
			return stuckWrite{c, entered, make(chan struct{}), new(sync.Once)}
		}}
	}), port, "")
	<-entered
	require.NoError(t, <-stopAsync(t, m), "Stop frees the write by closing the connection")
	b, _ := io.ReadAll(c)
	assert.Empty(t, b)
	eof(t, <-accepted)
	n, _ := m.state()
	assert.Zero(t, n)
}

// The server's read deadline covers the request; the tunnel must outlive it.
func TestTunnel_OutlivesServerReadTimeout(t *testing.T) {
	const readTimeout = 100 * time.Millisecond
	port, accepted := upstream(t, "127.0.0.1:0")
	c := open(t, served(t, New(), nil, func(s *http.Server) { s.ReadTimeout = readTimeout }), port, "")
	require.Equal(t, http.StatusSwitchingProtocols, c.status)
	s := <-accepted
	<-time.After(3 * readTimeout) // nothing to wait for: the point is that this much time passes
	_, err := io.WriteString(c, "late")
	require.NoError(t, err)
	buf := make([]byte, 4)
	_, err = io.ReadFull(s, buf)
	require.NoError(t, err)
	assert.True(t, bytes.Equal([]byte("late"), buf), strconv.Quote(string(buf)))
}
