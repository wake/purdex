package nex

import (
	"net/http"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// What the daemon's outer chain finds in the service registry (caller token spec §5.1).
const (
	// CallerAuthKey is a nexcallers.Authenticator, there once the callers' database is open, engine or not.
	CallerAuthKey = "nex.callers.authenticator"
	// CallerGatewayKey is the http.Handler every caller's request goes to, there once the module is initialized; without an engine it answers 503.
	CallerGatewayKey = "nex.callers.gateway"
)

type callerAuth struct{ st *callerdb.Store }

func (a callerAuth) AuthenticateCaller(token string) (nexcallers.Principal, bool) {
	c, ok := a.st.Authenticate(token)
	return nexcallers.Principal{ID: c.ID, Name: c.Name}, ok
}

type callerGateway struct {
	m        *Module
	slot     chan struct{} // held while the engine answers a read
	requests callerRequests
	// What stops an execution, and the lease that needs, has its own of both: nothing that reads or starts something is in its way.
	controlSlot chan struct{}
	controls    callerRequests
}

// CallerGateway is all of the daemon a caller can reach (caller token spec §5.2): the routes here, and 403 for anything else.
func (m *Module) CallerGateway() http.Handler {
	g, mux := &callerGateway{m: m, slot: make(chan struct{}, 1), controlSlot: make(chan struct{}, 1)}, http.NewServeMux()
	mux.HandleFunc("/", g.requests.limited(func(w http.ResponseWriter, _ *http.Request) { callerError(w, http.StatusForbidden, "caller_forbidden") }))
	mux.HandleFunc("GET "+RoutePrefix+"/v1/executions", g.requests.limited(g.handleList))
	mux.HandleFunc("GET "+RoutePrefix+"/v1/executions/{id}", g.requests.limited(g.handleGet))
	mux.HandleFunc("GET "+RoutePrefix+"/v1/executions/{id}/events", g.requests.limited(g.handleEvents))
	mux.HandleFunc("GET "+RoutePrefix+"/v1/capabilities", g.requests.limited(g.handleCapabilities))
	mux.HandleFunc("GET "+RoutePrefix+"/v1/events", g.handleStream)
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions", g.handleTurn(turnCreate, g.prepareCreate))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/messages", g.handleTurn(turnSend, g.prepareSend))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/attach", g.handleWrite(writeAttach))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/attach/renew", g.handleWrite(writeRenew))
	mux.HandleFunc("DELETE "+RoutePrefix+"/v1/executions/{id}/attach", g.handleWrite(writeRelease))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/archive", g.handleWrite(writeArchive))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/interrupt", g.handleWrite(writeInterrupt))
	mux.HandleFunc("POST "+RoutePrefix+"/v1/executions/{id}/terminate", g.handleWrite(writeTerminate))
	return m.callerHandler(mux)
}

// callerHandler is what holds for every answer to a caller, with an engine or without.
func (m *Module) callerHandler(next http.Handler) http.Handler {
	return m.audited(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.ContentLength != 0 { // until callerBody reads it. Go reads what is left before it sends an answer, for as long as it takes to come
			w.Header().Set("Connection", "close")
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
		}
		next.ServeHTTP(w, r)
	}))
}

// callerPrincipal is a caller's name to Nexen. It is below pdx:<hostID>/, so the App can take its workers over, and the colon
// keeps it apart from every client's (clientIDPattern).
func callerPrincipal(hostID, callerID string) string { return "pdx:" + hostID + "/caller:" + callerID }
