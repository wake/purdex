package quota

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCredIsRedacted(t *testing.T) {
	c := newCred("sentinel-token-123", Identity{}, "", map[string]string{"account_id": "sentinel-acct"})
	assert.Len(t, c.Fingerprint, 16)
	b, err := json.Marshal(c)
	require.NoError(t, err)
	for _, s := range []string{fmt.Sprintf("%v", c), fmt.Sprintf("%+v", c), fmt.Sprintf("%#v", c), string(b), fmt.Sprint(&c)} {
		assert.NotContains(t, s, "sentinel")
		assert.Contains(t, s, "[redacted]")
	}
}

func get(t *testing.T, client *http.Client, url string, out any) error {
	t.Helper()
	req, err := http.NewRequest("GET", url, nil)
	require.NoError(t, err)
	return getJSON(context.Background(), client, req, out)
}

func TestGetJSONDoesNotFollowRedirects(t *testing.T) {
	var hits atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer other.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, other.URL, http.StatusFound) }))
	defer first.Close()
	err := get(t, NewClient(), first.URL, &struct{}{})
	var he *HTTPError
	require.ErrorAs(t, err, &he)
	assert.Equal(t, 302, he.Status)
	assert.Zero(t, hits.Load())
}

func TestClientIgnoresProxyEnvironment(t *testing.T) {
	var hits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	assert.Error(t, get(t, NewClient(), "http://quota-test.invalid/x", &struct{}{}))
	assert.Zero(t, hits.Load())
}

func TestDefaultBaseURLsAreTheOfficialHosts(t *testing.T) {
	assert.Equal(t, "https://api.anthropic.com", ClaudeBaseURL)
	assert.Equal(t, "https://chatgpt.com", CodexBaseURL)
}

func TestRetryAfterFormats(t *testing.T) {
	date := time.Now().Add(90 * time.Second).UTC().Format(http.TimeFormat)
	for _, c := range []struct {
		header   string
		min, max time.Duration
	}{{"120", 120 * time.Second, 120 * time.Second}, {date, 60 * time.Second, 91 * time.Second}, {"0", 0, 0},
		{"Mon, 01 Jan 2001 00:00:00 GMT", 0, 0}, {"999999999", 24 * time.Hour, 24 * time.Hour}} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Retry-After", c.header)
			w.WriteHeader(429)
		}))
		var he *HTTPError
		require.ErrorAs(t, get(t, NewClient(), srv.URL, &struct{}{}), &he, c.header)
		assert.True(t, he.HasRetryAfter, c.header)
		assert.GreaterOrEqual(t, he.RetryAfter, c.min, c.header)
		assert.LessOrEqual(t, he.RetryAfter, c.max, c.header)
		srv.Close()
	}
	for _, h := range []string{"", "soon", "120.0", "-1", "999999999999999999999"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Retry-After", h)
			w.WriteHeader(429)
		}))
		var he *HTTPError
		require.ErrorAs(t, get(t, NewClient(), srv.URL, &struct{}{}), &he)
		assert.False(t, he.HasRetryAfter, "%q says nothing", h)
		srv.Close()
	}
}

func TestGetJSONBodyLimitAndErrorText(t *testing.T) {
	big := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"a":"%s"}`, strings.Repeat("x", maxBody))
	}))
	defer big.Close()
	assert.Error(t, get(t, NewClient(), big.URL, &struct{}{}))

	for _, status := range []int{200, 401} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Echo", "sentinel-header")
			w.WriteHeader(status)
			fmt.Fprint(w, `sentinel-body {not json`)
		}))
		err := get(t, NewClient(), srv.URL, &struct{}{})
		require.Error(t, err)
		assert.NotContains(t, err.Error(), "sentinel")
		srv.Close()
	}
}
