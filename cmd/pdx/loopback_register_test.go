package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
)

// With the real modules registered into a real core, /api/info announces loopback.tunnel.v1 and the route is the module's.
func TestRegisterServeModules_Loopback(t *testing.T) {
	c, mux := realDaemonMux(t)
	info := callWith(t, c, http.MethodGet, "/api/info", "t", nil)
	require.Equal(t, http.StatusOK, info.Code)
	var body struct{ Capabilities []string }
	require.NoError(t, json.Unmarshal(info.Body.Bytes(), &body))
	assert.Contains(t, body.Capabilities, "loopback.tunnel.v1")
	_, pattern := mux.Handler(httptest.NewRequest("GET", "/api/loopback/80", nil))
	assert.Equal(t, "GET /api/loopback/{port}", pattern)
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// tunnelAsk sends one upgrade request with the given extra header lines and returns the status, the answer (headers and body) and connection.
func tunnelAsk(t *testing.T, srv *httptest.Server, target string, headers ...string) (int, string, net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	require.NoError(t, conn.SetDeadline(time.Now().Add(10*time.Second)))
	req := "GET " + target + " HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: pdx-loopback\r\n"
	for _, h := range headers {
		req += h + "\r\n"
	}
	_, err = io.WriteString(conn, req+"\r\n")
	require.NoError(t, err)
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	require.NoError(t, err)
	body := fmt.Sprintln(resp.Header)
	if resp.StatusCode != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(resp.Body)
		body += string(b)
	}
	return resp.StatusCode, body, conn, br
}

// Through the real outer handler: what each layer refuses before the tunnel, then the admin's tunnel (the whole chain lets
// the connection be hijacked), with no token in the log or in any answer.
func TestLoopback_RealOuterHandler(t *testing.T) {
	const admin = "admin-secret-token"
	const peer = "peer-secret-token"
	c, mux := realDaemonMux(t)
	c.CfgMu.Lock()
	c.Cfg.Token = admin
	c.Cfg.Peers.Hosts = []config.PeerHost{{Alias: "air", InboundToken: peer}}
	c.CfgMu.Unlock()

	logs := &syncBuffer{}
	before := log.Writer()
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(before) })

	mint := callWith(t, c, http.MethodPost, "/api/devices", admin, map[string]any{
		"pairing_id": "00000000-0000-4000-8000-00000000000a", "profile_id": "p_0123456789ab", "label": "iPhone", "client": map[string]any{"kind": "app", "label": "Purdex.app"},
	})
	require.Equal(t, http.StatusCreated, mint.Code, mint.Body.String())
	var device struct{ Token string }
	require.NoError(t, json.Unmarshal(mint.Body.Bytes(), &device))

	srv := httptest.NewServer(newOuterHandler(c, mux, mux, []string{"127.0.0.1"}))
	t.Cleanup(srv.Close)

	ticketReq, _ := http.NewRequest("POST", srv.URL+"/api/ws-ticket", nil)
	ticketReq.Header.Set("Authorization", "Bearer "+admin)
	resp, err := http.DefaultClient.Do(ticketReq)
	require.NoError(t, err)
	var ticket struct{ Ticket string }
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&ticket))
	resp.Body.Close()
	require.NotEmpty(t, ticket.Ticket)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		s, err := ln.Accept()
		if err != nil {
			return
		}
		defer s.Close()
		_, _ = io.Copy(s, s)
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	path := "/api/loopback/" + port
	var answers []string

	for _, r := range []struct {
		name, target string
		headers      []string
		status       int
		body         string
	}{
		{"no token", path, nil, 401, ""},
		{"wrong token", path, []string{"Authorization: Bearer nope"}, 401, ""},
		{"peer token", path, []string{"Authorization: Bearer " + peer}, 401, ""},
		{"ticket", path + "?ticket=" + ticket.Ticket, nil, 401, ""},
		{"paired device", path, []string{"Authorization: Bearer " + device.Token}, 403, "device_forbidden"},
	} {
		status, body, _, _ := tunnelAsk(t, srv, r.target, r.headers...)
		assert.Equal(t, r.status, status, r.name)
		assert.Contains(t, body, r.body, r.name)
		answers = append(answers, body)
	}

	// The ticket is still good (the ask above did not use it up) and the outer layer takes it for a WebSocket handshake; the
	// tunnel refuses a request dressed up to be both.
	status, body, _, _ := tunnelAsk(t, srv, path+"?ticket="+ticket.Ticket, "Upgrade: websocket", "Sec-WebSocket-Version: 13")
	assert.Equal(t, http.StatusUpgradeRequired, status)
	assert.Contains(t, body, "upgrade_required")
	answers = append(answers, body)

	other := httptest.NewServer(newOuterHandler(c, mux, mux, []string{"10.9.9.9"}))
	t.Cleanup(other.Close)
	status, body, _, _ = tunnelAsk(t, other, path, "Authorization: Bearer "+admin)
	assert.Equal(t, http.StatusForbidden, status, "address not allowed")
	answers = append(answers, body)

	status, body, conn, br := tunnelAsk(t, srv, path, "Authorization: Bearer "+admin)
	require.Equal(t, http.StatusSwitchingProtocols, status)
	answers = append(answers, body)
	_, err = io.WriteString(conn, "ping")
	require.NoError(t, err)
	buf := make([]byte, 4)
	_, err = io.ReadFull(br, buf)
	require.NoError(t, err)
	assert.Equal(t, "ping", string(buf))
	require.NoError(t, conn.Close())

	require.Eventually(t, func() bool { return strings.Contains(logs.String(), "loopback: port="+port+" result=closed") }, 5*time.Second, time.Millisecond)
	for _, secret := range []string{admin, peer, device.Token, ticket.Ticket} {
		assert.NotContains(t, logs.String(), secret)
		assert.NotContains(t, strings.Join(answers, "\n"), secret)
	}
}
