// cmd/pdx/http_chain.go
package main

import (
	"net/http"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/middleware"
	devicesmod "github.com/wake/purdex/internal/module/devices"
	hosttransfermod "github.com/wake/purdex/internal/module/hosttransfer"
	"github.com/wake/purdex/internal/module/nex"
	peersmod "github.com/wake/purdex/internal/module/peers"
	"github.com/wake/purdex/internal/nexcallers"
)

// registryDevices is the devices module as the token middleware reaches it: through the service registry, when the module
// is mounted and open (it publishes its authenticator at Init). Looked up on every use, so it needs no boot ordering.
type registryDevices struct{ c *core.Core }

func (r registryDevices) AuthenticateToken(token string) (devices.Principal, bool) {
	svc, ok := r.c.Registry.Get(devicesmod.RegistryKey)
	if !ok {
		return devices.Principal{}, false
	}
	a, ok := svc.(devices.Authenticator)
	if !ok {
		return devices.Principal{}, false
	}
	return a.AuthenticateToken(token)
}

// RefreshPrincipal is what a redeemed device ticket is held to (devices.Refresher): the module's current answer for the
// device id. Without it the middleware would refuse every device ticket.
func (r registryDevices) RefreshPrincipal(deviceID string) (devices.Principal, bool) {
	svc, ok := r.c.Registry.Get(devicesmod.RegistryKey)
	if !ok {
		return devices.Principal{}, false
	}
	ref, ok := svc.(devices.Refresher)
	if !ok {
		return devices.Principal{}, false
	}
	return ref.RefreshPrincipal(deviceID)
}

// registryTracker is the devices module's WebSocket tracker as the chain reaches it: through the service registry, looked
// up on every request; with no module mounted the request passes through.
type registryTracker struct{ c *core.Core }

func (r registryTracker) Track(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if svc, ok := r.c.Registry.Get(devicesmod.ConnsKey); ok {
			if t, ok := svc.(devices.Tracker); ok {
				t.Track(next).ServeHTTP(w, req)
				return
			}
		}
		next.ServeHTTP(w, req)
	})
}

// registryCallers is the nex module's caller tokens as the token middleware reaches them, as registryDevices is.
type registryCallers struct{ c *core.Core }

func (r registryCallers) AuthenticateCaller(token string) (nexcallers.Principal, bool) {
	svc, _ := r.c.Registry.Get(nex.CallerAuthKey)
	a, ok := svc.(nexcallers.Authenticator)
	if !ok {
		return nexcallers.Principal{}, false
	}
	return a.AuthenticateCaller(token)
}

// callersApart sends a scoped caller's request to the callers' gateway, and every other one on. It comes straight after the token
// check, so no route of the daemon is within a caller's reach, whatever is added later (caller token spec §5.1).
func callersApart(c *core.Core, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := nexcallers.PrincipalFrom(r.Context()); !ok {
			next.ServeHTTP(w, r)
			return
		}
		svc, _ := c.Registry.Get(nex.CallerGatewayKey)
		gateway, ok := svc.(http.Handler)
		if !ok {
			httpx.WriteError(w, http.StatusServiceUnavailable, "nex_unavailable", "")
			return
		}
		gateway.ServeHTTP(w, r)
	})
}

// newOuterHandler builds the daemon's outer http.Handler: /api/health
// (CORS only), the /api/peers prefix chain (PeerAuth, no TokenAuth) and the
// general chain (today's, minus PeerRouteAuth) for everything else.
// routes is the ServeMux the modules register on (the device scope asks it which pattern a request would reach); inner is
// what serves the request (normally the same mux). A nil routes refuses every device request.
func newOuterHandler(c *core.Core, routes *http.ServeMux, inner http.Handler, allow []string) http.Handler {
	tokenFn := func() string {
		c.CfgMu.RLock()
		defer c.CfgMu.RUnlock()
		return c.Cfg.Token
	}
	isPairing := func() bool { return c.Pairing.Get() == core.StatePairing }

	// peersmod.HostMatcher: the host-token match and its observation (the
	// peers module's rotation note) are one critical section under
	// CfgMu.RLock, so a config writer cannot interleave between them.
	peerChain := middleware.CORS(middleware.IPWhitelist(allow)(middleware.PairingGuard(isPairing)(
		middleware.PeerAuth(tokenFn, peersmod.HostMatcher(c), peersmod.HostRoutePolicy)(inner))))
	general := middleware.CORS(middleware.IPWhitelist(allow)(middleware.PairingGuard(isPairing)(
		middleware.TokenAuthWithCallers(tokenFn, c.Tickets, registryDevices{c}, registryCallers{c})(
			callersApart(c, registryTracker{c}.Track(deviceScope(routes, inner)))))))

	// The pairing claim (QR pairing spec §4.2) is the one route that takes no bearer: the phone has no credential yet and the
	// code is it. It skips TokenAuth and so never carries a principal (the device scope has nothing to scope); the route checks
	// its own source (tailnet / loopback) and keeps its own failure limiter. The exemption is this one exact path and method.
	claim := middleware.CORS(middleware.IPWhitelist(allow)(middleware.PairingGuard(isPairing)(inner)))

	// The first pairing of a quick-mode daemon (#1950): it starts with no token, and the phone gets one by showing the pairing
	// secret (verify) and then the setup secret it is given (setup) — each route checks its secret itself, and neither can
	// run once paired. So these two exact paths take no bearer, and only while the daemon is pairing; once it is not, they
	// are ordinary routes of the general chain (a token is needed, as for everything else).
	pairOpen := middleware.CORS(middleware.IPWhitelist(allow)(middleware.PairingGuard(isPairing)(inner)))
	pairRoute := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isPairing() {
			pairOpen.ServeHTTP(w, r)
			return
		}
		general.ServeHTTP(w, r)
	})

	outer := http.NewServeMux()
	outer.Handle("POST "+hosttransfermod.ClaimRoute, claim)
	outer.Handle("POST /api/pair/verify", pairRoute)
	outer.Handle("POST /api/pair/setup", pairRoute)
	outer.Handle("GET /api/health", middleware.CORS(http.HandlerFunc(c.HandleHealth)))
	outer.Handle("/api/peers", peerChain)
	outer.Handle("/api/peers/", peerChain)
	outer.Handle("/", general)
	return processInflight.Wrap(outer)
}
