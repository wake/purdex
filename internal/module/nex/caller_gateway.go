package nex

import (
	"net/http"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// What the daemon's outer chain finds in the service registry (caller token spec §5.1).
const (
	// CallerAuthKey is a nexcallers.Authenticator, there once the callers' database is open, engine or not.
	CallerAuthKey = "nex.callers.authenticator"
	// CallerGatewayKey is the http.Handler every caller's request goes to, there once the engine runs.
	CallerGatewayKey = "nex.callers.gateway"
)

type callerAuth struct{ st *callerdb.Store }

func (a callerAuth) AuthenticateCaller(token string) (nexcallers.Principal, bool) {
	c, ok := a.st.Authenticate(token)
	return nexcallers.Principal{ID: c.ID, Name: c.Name}, ok
}

// NewCallerGateway is all of the daemon a caller can reach. It has no routes yet: a caller is known, and may do nothing.
func NewCallerGateway() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, http.StatusForbidden, "caller_forbidden", "")
	})
}

// callerPrincipal is a caller's name to Nexen. It is below pdx:<hostID>/, so the App can take its workers over, and the colon
// keeps it apart from every client's (clientIDPattern).
func callerPrincipal(hostID, callerID string) string { return "pdx:" + hostID + "/caller:" + callerID }
