package nex

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/nexcallers"
)

// What the daemon's chain finds in the registry, with a token the admin API really made.
func TestCallerServices(t *testing.T) {
	f := newCallersFixture(t, nil)
	id, token := f.create(t, "chat")
	svc, ok := f.m.core.Registry.Get(CallerAuthKey)
	require.True(t, ok)
	auth := svc.(nexcallers.Authenticator)
	p, ok := auth.AuthenticateCaller(token)
	assert.True(t, ok)
	assert.Equal(t, nexcallers.Principal{ID: id, Name: "chat"}, p)

	svc, ok = f.m.core.Registry.Get(CallerGatewayKey)
	require.True(t, ok)
	for _, path := range []string{"/", "/api/nex/v1/executions", "/api/sessions"} {
		rec := httptest.NewRecorder()
		svc.(http.Handler).ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		assert.Equal(t, http.StatusForbidden, rec.Code, path)
		assert.Equal(t, "caller_forbidden", errorOf(rec), path)
	}

	_, err := f.m.callers.Revoke(id)
	require.NoError(t, err)
	_, ok = auth.AuthenticateCaller(token)
	assert.False(t, ok, "revoked")
}

// Without an engine the token is still known, and there is no gateway: the chain answers 503.
func TestCallerServices_EngineDown(t *testing.T) {
	f := newCallersFixture(t, errors.New("engine"))
	_, ok := f.m.core.Registry.Get(CallerAuthKey)
	assert.True(t, ok)
	_, ok = f.m.core.Registry.Get(CallerGatewayKey)
	assert.False(t, ok)
}

func TestCallerPrincipalName(t *testing.T) {
	name := func(ctx context.Context) string {
		r := httptest.NewRequest("GET", "/", nil).WithContext(ctx)
		r.Header.Set(ClientHeader, "tab-1")
		got, err := principalAuth("host1").Authenticate(r)
		require.NoError(t, err)
		return got
	}
	a := name(nexcallers.WithPrincipal(context.Background(), nexcallers.Principal{ID: "nc_aaaaaaaaaaaa", Name: "x"}))
	b := name(nexcallers.WithPrincipal(context.Background(), nexcallers.Principal{ID: "nc_bbbbbbbbbbbb", Name: "x"}))
	assert.Equal(t, "pdx:host1/caller:nc_aaaaaaaaaaaa", a, "its own header is not part of it")
	assert.NotEqual(t, a, b)
	assert.True(t, newCallersFixture(t, nil).m.isPdxPrincipal(a), "the App can take its worker over")
	assert.Equal(t, "pdx:host1/tab-1", name(context.Background()))
	assert.False(t, clientIDPattern.MatchString("caller:nc_aaaaaaaaaaaa"), "no client can name itself like a caller")
}
