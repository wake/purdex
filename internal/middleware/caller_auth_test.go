package middleware_test

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/middleware"
	"github.com/wake/purdex/internal/nexcallers"
)

// Made up, in the shape of a caller token.
var liveCaller, goneCaller = nexcallers.TokenPrefix + strings.Repeat("a1", 32), nexcallers.TokenPrefix + strings.Repeat("b2", 32)

type fakeCallers struct{ asked int }

func (f *fakeCallers) AuthenticateCaller(token string) (nexcallers.Principal, bool) {
	f.asked++
	return nexcallers.Principal{ID: "nc_0123456789ab", Name: "chat"}, token == liveCaller
}

var echoCaller = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	_, device := devices.PrincipalFrom(r.Context())
	if devices.IsAdmin(r.Context()) || device {
		p.ID = "more than a caller"
	}
	w.Write([]byte(p.ID))
})

// callerReq is a request of token from remote to local ("" for a connection whose own end is not known).
func callerReq(token, remote, local string) *http.Request {
	r := httptest.NewRequest("GET", "/api/x", nil)
	r.RemoteAddr = remote
	r.Header.Set("Authorization", "Bearer "+token)
	if local != "" {
		a, err := net.ResolveTCPAddr("tcp", local)
		if err != nil {
			panic(err)
		}
		r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.Addr(a)))
	}
	return r
}

func callerChain(admin string, callers nexcallers.Authenticator) http.Handler {
	return middleware.TokenAuthWithCallers(func() string { return admin }, nil, nil, callers)(echoCaller)
}

func serve(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func TestCallerAuth_Source(t *testing.T) {
	for _, tc := range []struct {
		name, remote, local string
		ok                  bool
	}{
		{"loopback", "127.0.0.1:5000", "", true},
		{"IPv6 loopback", "[::1]:5000", "", true},
		{"mapped loopback", "[::ffff:127.0.0.1]:5000", "", true},
		{"this host's own address", "100.64.0.2:5000", "100.64.0.2:7860", true},
		{"its own address, mapped on one end", "[::ffff:100.64.0.2]:5000", "100.64.0.2:7860", true},
		{"its own link-local address", "[fe80::1%en0]:5000", "[fe80::1]:7860", true},
		{"another host of the tailnet", "100.64.0.4:5000", "100.64.0.2:7860", false},
		{"own end not known", "100.64.0.2:5000", "", false},
		{"no port", "127.0.0.1", "", false},
		{"not an address", "localhost:5000", "127.0.0.1:7860", false},
		{"empty", "", "127.0.0.1:7860", false},
	} {
		callers := &fakeCallers{}
		rec := serve(callerChain("admin", callers), callerReq(liveCaller, tc.remote, tc.local))
		if tc.ok {
			assert.Equal(t, 200, rec.Code, tc.name)
			assert.Equal(t, "nc_0123456789ab", rec.Body.String(), tc.name)
			continue
		}
		assert.Equal(t, 401, rec.Code, tc.name)
		assert.Zero(t, callers.asked, "%s: a token from elsewhere is not even looked up", tc.name)
	}
}

// A header never makes a source local, and one a proxy adds makes it foreign whatever it says.
func TestCallerAuth_ForwardedHeaders(t *testing.T) {
	for _, h := range []string{"X-Forwarded-For", "Forwarded", "Via"} {
		for _, v := range []string{"", "127.0.0.1"} {
			r := callerReq(liveCaller, "127.0.0.1:5000", "127.0.0.1:7860")
			r.Header.Set(h, v)
			assert.Equal(t, 401, serve(callerChain("admin", &fakeCallers{}), r).Code, "%s: %q", h, v)
		}
	}
	r := callerReq(liveCaller, "100.64.0.4:5000", "100.64.0.2:7860")
	r.Header.Set("X-Real-IP", "127.0.0.1")
	assert.Equal(t, 401, serve(callerChain("admin", &fakeCallers{}), r).Code)
}

// Nothing tells a valid token that may not be used from one that does not exist.
func TestCallerAuth_SameRefusal(t *testing.T) {
	const here = "127.0.0.1:5000"
	proxied := callerReq(liveCaller, here, "")
	proxied.Header.Set("Via", "x")
	dump := func(h http.Handler, r *http.Request) string {
		raw, err := httputil.DumpResponse(serve(h, r).Result(), true)
		require.NoError(t, err)
		return string(raw)
	}
	want := dump(callerChain("admin", &fakeCallers{}), callerReq("nonsense", here, ""))
	assert.Contains(t, want, "401")
	for name, got := range map[string]string{
		"revoked":          dump(callerChain("admin", &fakeCallers{}), callerReq(goneCaller, here, "")),
		"from elsewhere":   dump(callerChain("admin", &fakeCallers{}), callerReq(liveCaller, "100.64.0.4:1", "100.64.0.2:2")),
		"proxied":          dump(callerChain("admin", &fakeCallers{}), proxied),
		"no authenticator": dump(callerChain("admin", nil), callerReq(liveCaller, here, "")),
		"no admin token":   dump(callerChain("", &fakeCallers{}), callerReq(liveCaller, here, "")),
	} {
		assert.Equal(t, want, got, name)
	}
}
