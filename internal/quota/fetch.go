package quota

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
)

var (
	ErrNoLogin = errors.New("quota: not logged in")
	ErrExpired = errors.New("quota: login expired")
	ErrAPIKey  = errors.New("quota: billed by API key")
)

const (
	maxBody       = 1 << 20
	maxRetryAfter = 24 * time.Hour
)

// Source is one provider's way to learn who is logged in and what the quota is. Credential reads the login (it never writes it) and
// Fetch asks the provider with it.
type Source interface {
	Provider() string
	Key() string                                        // what tells two sources of one provider apart: provider plus config directory, or the provider alone
	Account() (Identity, error)                         // who is logged in now; sends nothing; ErrNoLogin, any other error means it cannot tell
	Credential(ctx context.Context) (Cred, error)       // with ErrExpired the Cred holds the Fingerprint and nothing else
	Fetch(ctx context.Context, c Cred) (Reading, error) // *HTTPError or another error; the reading has no AccountID
}

// HTTPError is a non-2xx answer. It carries the status and Retry-After only, never the body.
type HTTPError struct {
	Status        int
	RetryAfter    time.Duration // capped at 24 hours
	HasRetryAfter bool          // the header was there and valid
	Refused       string        // fingerprint of the token the 401/403 was for, when that is not the Cred's own (a token swapped in during Fetch)
}

func (e *HTTPError) Error() string { return "http " + strconv.Itoa(e.Status) }

// Cred is a login token. Every way of printing it says "[redacted]".
type Cred struct {
	Token       string
	Fingerprint string // sha256(Token), first 16 hex
	Identity
	Plan  string
	extra map[string]string
}

func newCred(token string, id Identity, plan string, extra map[string]string) Cred {
	return Cred{Token: token, Fingerprint: fingerprint(token), Identity: id, Plan: plan, extra: extra}
}

func fingerprint(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])[:16]
}

// expired says which token has passed its own date, without handing it out.
func expired(token string) (Cred, error) {
	return Cred{Fingerprint: fingerprint(token)}, ErrExpired
}

func (Cred) String() string               { return "[redacted]" }
func (Cred) GoString() string             { return "[redacted]" }
func (Cred) MarshalJSON() ([]byte, error) { return []byte(`"[redacted]"`), nil }

// NewClient never follows a redirect and never uses a proxy from the environment: the token goes to one host only.
func NewClient() *http.Client {
	return &http.Client{
		Timeout:       10 * time.Second,
		Transport:     &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// send sends req; its errors name a class, never the request.
func send(ctx context.Context, client *http.Client, req *http.Request) (*http.Response, error) {
	resp, err := client.Do(req.WithContext(ctx))
	if err != nil {
		var ne net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
			return nil, errors.New("timeout")
		}
		return nil, errors.New("network")
	}
	return resp, nil
}

func statusError(resp *http.Response) *HTTPError {
	he := &HTTPError{Status: resp.StatusCode}
	he.RetryAfter, he.HasRetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	return he
}

// getJSON sends req and decodes a 2xx body (at most 1 MiB) into out. Its errors name a status or a class, never the body or a header.
func getJSON(ctx context.Context, client *http.Client, req *http.Request, out any) error {
	resp, err := send(ctx, client, req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return statusError(resp)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil {
		return errors.New("network")
	}
	if len(b) > maxBody {
		return errors.New("body too large")
	}
	if json.Unmarshal(b, out) != nil {
		return errors.New("decode")
	}
	return nil
}

// parseRetryAfter reads seconds or an HTTP date (a past one is 0); false when the header is absent or says neither.
func parseRetryAfter(h string, now time.Time) (time.Duration, bool) {
	if s, err := strconv.ParseInt(h, 10, 64); err == nil && s >= 0 {
		return time.Duration(min(s, int64(maxRetryAfter/time.Second))) * time.Second, true
	}
	t, err := http.ParseTime(h)
	if err != nil {
		return 0, false
	}
	return min(max(t.Sub(now), 0), maxRetryAfter), true
}

const (
	ClaudeBaseURL = "https://api.anthropic.com"
	CodexBaseURL  = "https://chatgpt.com"
	GrokBaseURL   = "https://cli-chat-proxy.grok.com"
)
