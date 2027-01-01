package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/devices"
	hosttransfermod "github.com/wake/purdex/internal/module/hosttransfer"
	"github.com/wake/purdex/internal/module/nex"
	"github.com/wake/purdex/internal/nexcallers"
)

// Made up, in the shape of a caller token.
var chainCallerToken = nexcallers.TokenPrefix + strings.Repeat("c3", 32)

type chainCallers struct{}

func (chainCallers) AuthenticateCaller(token string) (nexcallers.Principal, bool) {
	return nexcallers.Principal{ID: "nc_0123456789ab", Name: "chat"}, token == chainCallerToken
}

// callerChainFixture is the daemon's whole outer chain around counters: what reached the modules' mux, and what the gateway.
type callerChainFixture struct {
	c              *core.Core
	outer          http.Handler
	inner, gateway int
	marked         bool // a request that reached the modules' mux had a caller on it
}

func newCallerChain(allow []string, services ...string) *callerChainFixture {
	f := &callerChainFixture{c: newTestCore(&config.Config{Token: "admin-tok"})}
	for _, s := range services {
		switch s {
		case nex.CallerAuthKey:
			f.c.Registry.Register(s, chainCallers{})
		case nex.CallerGatewayKey:
			f.c.Registry.Register(s, http.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				f.gateway++
				nex.New().CallerGateway().ServeHTTP(w, r)
			})))
		}
	}
	routes := http.NewServeMux()
	routes.HandleFunc("/", func(http.ResponseWriter, *http.Request) {}) // the device scope's view: everything exists
	f.outer = newOuterHandler(f.c, routes, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.inner++
		_, f.marked = nexcallers.PrincipalFrom(r.Context())
	}), allow)
	return f
}

func (f *callerChainFixture) do(method, target, bearer string, more ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	r.RemoteAddr = "127.0.0.1:5000"
	r.Header.Set("Authorization", "Bearer "+bearer)
	for _, m := range more {
		m(r)
	}
	rec := httptest.NewRecorder()
	f.outer.ServeHTTP(rec, r)
	return rec
}

// otherChain is the routes that never look at a general bearer (spec §5.1); they are tried one by one below.
func otherChain(method, path string) bool {
	return path == "/api/peers" || strings.HasPrefix(path, "/api/peers/") ||
		path == "/api/health" && (method == "GET" || method == "HEAD") || method == "POST" && path == hosttransfermod.ClaimRoute
}

// callersOwn is the routes the callers' gateway has (spec §5.2). Here it has no engine behind it: 404 for an id, 500 for the rest,
// and 400 for a request that needs a body.
func callersOwn(method, path string) (status int) {
	switch method + " " + path {
	case "POST /api/nex/v1/executions/x/attach", "POST /api/nex/v1/executions/x/attach/renew", "DELETE /api/nex/v1/executions/x/attach",
		"POST /api/nex/v1/executions/x/archive", "POST /api/nex/v1/executions/x/interrupt", "POST /api/nex/v1/executions/x/terminate",
		"POST /api/nex/v1/executions", "POST /api/nex/v1/executions/x/messages":
		return 400
	}
	if method != "GET" && (method != "HEAD" || path == "/api/nex/v1/events") {
		return 0
	}
	return map[string]int{"/api/nex/v1/executions": 500, "/api/nex/v1/capabilities": 500, "/api/nex/v1/events": 400, "/api/nex/v1/executions/x": 404, "/api/nex/v1/executions/x/events": 404}[path]
}

// No route of the daemon is within a caller's reach, by any method, nor as a WebSocket handshake that also brings a good ticket
// of the admin. The routes come from the source, so one added later is tried too.
func TestCallerChain_NeverReachesMainMux(t *testing.T) {
	f := newCallerChain(nil, nex.CallerAuthKey, nex.CallerGatewayKey)
	paths := map[string]bool{"/": true, "/nothing/here": true}
	for _, p := range []string{"", "/v1/host", "/v1/events", "/v1/executions/x/prelude", "/v1/executions/x/tasks", "/v1/executions/x/attachments/x",
		"/v1/executions/x/messages/void", "/v1/executions/x/peer-messages", "/v1/executions/x/permissions/x", "/v1/executions/x/attach"} {
		paths["/api/nex"+p] = true // the engine's own, which are not in this source
	}
	for _, pattern := range scanRoutes(t) {
		paths[requestFor(pattern).URL.Path] = true
	}
	for p := range paths {
		for _, method := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "CONNECT"} {
			if otherChain(method, p) {
				continue
			}
			before := f.gateway
			rec := f.do(method, p, chainCallerToken)
			if own := callersOwn(method, p); own != 0 {
				require.Equal(t, own, rec.Code, "%s %s", method, p)
			} else {
				require.Equal(t, http.StatusForbidden, rec.Code, "%s %s", method, p)
				require.Contains(t, rec.Body.String(), "caller_forbidden", "%s %s", method, p)
			}
			require.Equal(t, before+1, f.gateway, "%s %s", method, p)
		}
		if !otherChain("GET", p) && callersOwn("GET", p) == 0 {
			ticket, err := f.c.Tickets.GenerateFor(devices.Caller{Admin: true}) // one for each: it is good for 30 seconds only
			require.NoError(t, err)
			rec := f.do("GET", p+"?ticket="+ticket, chainCallerToken, func(r *http.Request) { wsUpgrade(r) })
			require.Equal(t, http.StatusForbidden, rec.Code, "handshake %s", p)
			require.Contains(t, rec.Body.String(), "caller_forbidden", "handshake %s", p)
			_, unused := f.c.Tickets.ValidateCaller(ticket)
			require.True(t, unused, "%s: the caller's request used up the admin's ticket", p)
		}
		require.Equal(t, http.StatusNoContent, f.do("OPTIONS", p, chainCallerToken).Code, "OPTIONS %s", p)
		require.Zero(t, f.inner, "%s reached the modules' routes", p)
	}
	// other spellings of a route: answered by the outer mux (a redirect) or by the gateway, never by the modules' routes
	for _, p := range []string{"//api/sessions", "/api//sessions", "/x/../api/sessions", "/api/%73essions", "/api%2Fsessions", "/api/peers/../sessions",
		"/api/health/../sessions", "/api/sessions/"} {
		for _, method := range []string{"GET", "POST", "CONNECT"} {
			rec := f.do(method, p, chainCallerToken)
			require.NotEqual(t, 200, rec.Code, "%s %s", method, p)
			require.Zero(t, f.inner, "%s %s reached the modules' routes", method, p)
		}
	}
}

// The routes that take no general bearer do the same with a caller's token as without: none of them sees a caller.
func TestCallerChain_OtherChains(t *testing.T) {
	f := newCallerChain(nil, nex.CallerAuthKey, nex.CallerGatewayKey)
	assert.Equal(t, 200, f.do("GET", "/api/health", chainCallerToken).Code)
	assert.Equal(t, 401, f.do("GET", "/api/peers", chainCallerToken).Code)
	assert.Equal(t, 401, f.do("POST", "/api/peers/send", chainCallerToken).Code)
	assert.Zero(t, f.inner)
	f.do("POST", hosttransfermod.ClaimRoute, chainCallerToken)
	f.c.Pairing.Set(core.StatePairing)
	f.do("POST", "/api/pair/verify", chainCallerToken)
	f.do("POST", "/api/pair/setup", chainCallerToken)
	assert.Equal(t, 3, f.inner)
	assert.False(t, f.marked)
	assert.Zero(t, f.gateway)
}

func TestCallerChain_NexOff(t *testing.T) {
	assert.Equal(t, 401, newCallerChain(nil).do("GET", "/api/nex/v1/executions", chainCallerToken).Code, "nobody knows the token")
	f := newCallerChain(nil, nex.CallerAuthKey)
	rec := f.do("GET", "/api/nex/v1/executions", chainCallerToken)
	assert.Equal(t, 503, rec.Code, "no engine")
	assert.Contains(t, rec.Body.String(), "nex_unavailable")
	assert.Equal(t, 200, f.do("GET", "/api/sessions", "admin-tok").Code)
	assert.Equal(t, 1, f.inner, "only the admin's")
}

// Over a real connection: the addresses are those net/http found, not ones a test wrote.
func TestCallerChain_RealTCP(t *testing.T) {
	// the status, and how many requests reached the gateway: the address list refuses with 403 too
	get := func(allow []string, token, header string) [2]int {
		f := newCallerChain(allow, nex.CallerAuthKey, nex.CallerGatewayKey)
		srv := httptest.NewServer(f.outer)
		req, err := http.NewRequest("GET", srv.URL+"/api/sessions", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)
		if header != "" {
			req.Header.Set(header, "")
		}
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		srv.Close()
		return [2]int{resp.StatusCode, f.gateway}
	}
	assert.Equal(t, [2]int{403, 1}, get([]string{"127.0.0.1"}, chainCallerToken, ""))
	assert.Equal(t, [2]int{401, 0}, get([]string{"127.0.0.1"}, chainCallerToken, "x-forwarded-for"))
	assert.Equal(t, [2]int{403, 0}, get([]string{"10.9.9.9"}, chainCallerToken, ""))
	assert.Equal(t, [2]int{403, 0}, get([]string{"10.9.9.9"}, "nonsense", ""))
}
