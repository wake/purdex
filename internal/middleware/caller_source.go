package middleware

import (
	"net"
	"net/http"
	"net/netip"
)

// callerSourceAllowed says whether a scoped caller's request comes from this host (caller token spec §5.3): from loopback, or from
// the address the connection came in on. Only the connection's own two ends count. No header can make a request local; one that
// a proxy adds, even empty, makes it foreign, since what a local proxy passes on comes from somewhere else.
func callerSourceAllowed(r *http.Request) bool {
	for _, h := range []string{"X-Forwarded-For", "Forwarded", "Via"} {
		if _, ok := r.Header[h]; ok {
			return false
		}
	}
	from, ok := hostAddr(r.RemoteAddr)
	if !ok {
		return false
	}
	if from.IsLoopback() {
		return true
	}
	local, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok {
		return false
	}
	here, ok := hostAddr(local.String())
	return ok && here == from
}

// hostAddr is the address of an ip:port, the same for an IPv4 address and its IPv6-mapped form.
func hostAddr(s string) (netip.Addr, bool) {
	ap, err := netip.ParseAddrPort(s)
	return ap.Addr().Unmap().WithZone(""), err == nil
}
