package quota

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	GeminiBaseURL  = "https://cloudcode-pa.googleapis.com"
	GeminiTokenURL = "https://oauth2.googleapis.com/token"

	geminiMargin = time.Minute      // a token with less left than this is swapped, not sent
	geminiFresh  = 10 * time.Second // a credentials file younger than this may not match the account file yet
)

// Gemini reads <Home>/.gemini (read only) and asks Code Assist for the quota. The access token in the file lives an hour and only the CLI
// renews it, so the daemon swaps the refresh token for a token of its own and keeps it in memory: the files are never written.
// Only the poller's goroutine calls it, so the state below has no lock.
type Gemini struct {
	Home, HostID      string
	BaseURL, TokenURL string
	Client            *http.Client
	FindClient        func() (id, secret string, ok bool)
	Now               func() time.Time
	client            [2]string // the OAuth client once found
	minted            struct {
		refresh, token string // the token was swapped for this refresh token
		expires        time.Time
	}
}

func NewGemini(home, hostID string) *Gemini {
	return &Gemini{Home: home, HostID: hostID, BaseURL: GeminiBaseURL, TokenURL: GeminiTokenURL, Client: NewClient(), Now: time.Now,
		FindClient: func() (string, string, bool) { return geminiClientFrom(geminiCandidates(home)) }}
}

func (g *Gemini) Provider() string { return "gemini" }
func (g *Gemini) Key() string      { return "gemini" }

type geminiCreds struct {
	Access  string          `json:"access_token"`
	Refresh string          `json:"refresh_token"`
	Expiry  json.RawMessage `json:"expiry_date"` // unix milliseconds
}

func (g *Gemini) dir() string { return filepath.Join(g.Home, ".gemini") }

// readCreds says what oauth_creds.json holds; a file written a moment ago is an error for now, not an answer.
func (g *Gemini) readCreds() (c geminiCreds, err error) {
	path := filepath.Join(g.dir(), "oauth_creds.json")
	f, err := os.Open(path)
	var st os.FileInfo
	var b []byte
	if err == nil {
		defer f.Close()
		if st, err = f.Stat(); err == nil { // the date of the file that is read: the CLI replaces it whole, and the path may name the next one by then
			b, err = io.ReadAll(f)
		}
	}
	if errors.Is(err, os.ErrNotExist) {
		return c, ErrNoLogin
	}
	var raw map[string]json.RawMessage
	if err != nil || json.Unmarshal(b, &raw) != nil || raw == nil { // nil: the file says null
		return c, errors.New("quota: cannot read the gemini login")
	}
	_ = json.Unmarshal(b, &c) // a field of another type only loses itself
	if c.Access == "" && c.Refresh == "" {
		return c, ErrNoLogin
	}
	if d := g.Now().Sub(st.ModTime()); d >= 0 && d < geminiFresh {
		return c, errors.New("quota: the gemini login was just written")
	}
	return c, nil
}

func (g *Gemini) identity() (Identity, error) {
	b, err := os.ReadFile(filepath.Join(g.dir(), "google_accounts.json"))
	var a struct{ Active string }
	if !errors.Is(err, os.ErrNotExist) {
		var raw map[string]json.RawMessage
		if err != nil || json.Unmarshal(b, &raw) != nil || raw == nil {
			return Identity{}, errors.New("quota: cannot read the gemini account file")
		}
		_ = json.Unmarshal(b, &a)
	}
	if email := strings.TrimSpace(a.Active); email != "" {
		return Identity{AccountID: AccountKey("gemini", strings.ToLower(email)), Label: email}, nil
	}
	return Identity{AccountID: AccountKey("gemini", "host:"+g.HostID+":"+g.dir())}, nil
}

func (g *Gemini) Account() (Identity, error) {
	if _, err := g.readCreds(); err != nil {
		return Identity{}, err
	}
	return g.identity()
}

// Credential names the account before and after reading, like Claude's. Its token is the file's, the one swapped in earlier, or (extra
// "refresh") the refresh token that Fetch swaps for one; the fingerprint is always that of the token in the Cred.
func (g *Gemini) Credential(context.Context) (Cred, error) {
	before, err := g.Account()
	if err != nil {
		return Cred{}, err
	}
	c, err := g.readCreds()
	if err != nil {
		return Cred{}, err
	}
	if g.minted.refresh != c.Refresh {
		g.minted.token = ""
	}
	now := g.Now()
	ms, dated := grokNum(c.Expiry)
	token, extra, stale := c.Access, map[string]string(nil), false
	// The file's token is used while it has a minute left. One with no date that can be read is used only when there is nothing to swap
	// it for: the server decides.
	if c.Access == "" || (dated && !now.Add(geminiMargin).Before(time.UnixMilli(int64(ms)))) || (!dated && c.Refresh != "") {
		token = g.minted.token
		if token == "" || !now.Add(geminiMargin).Before(g.minted.expires) {
			if c.Refresh == "" {
				token, stale = c.Access, true
			} else {
				token, extra = c.Refresh, map[string]string{"refresh": "1"}
				if g.client[0] == "" {
					if id, secret, ok := g.FindClient(); ok {
						g.client = [2]string{id, secret}
					} else {
						stale = true // the CLI renews the file on its next run, and the client is looked for again
					}
				}
			}
		}
	}
	after, err := g.Account()
	if err != nil || after.AccountID != before.AccountID {
		return Cred{}, errors.New("quota: the gemini login changed while reading it")
	}
	if stale { // said only of the account that was checked
		return expired(token)
	}
	return newCred(token, after, "", extra), nil
}

// swap trades the refresh token for an access token. Only the error field of a 400 is looked at, and only against one fixed word.
func (g *Gemini) swap(ctx context.Context, refresh string) (string, error) {
	form := url.Values{"client_id": {g.client[0]}, "client_secret": {g.client[1]}, "refresh_token": {refresh}, "grant_type": {"refresh_token"}}
	req, err := http.NewRequest("POST", g.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", errors.New("request")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := send(ctx, g.Client, req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	switch {
	case err != nil:
		return "", errors.New("network")
	case resp.StatusCode == 429 || resp.StatusCode >= 500:
		return "", statusError(resp)
	case resp.StatusCode == 400:
		var e struct{ Error string }
		if len(b) <= maxBody && json.Unmarshal(b, &e) == nil && e.Error == "invalid_grant" {
			return "", &HTTPError{Status: 401, Refused: fingerprint(refresh)} // the login was revoked
		}
		return "", errors.New("quota: the gemini token request was refused") // our client or request, not the user's login
	case resp.StatusCode < 200 || resp.StatusCode > 299:
		return "", errors.New("quota: the gemini token request was refused")
	case len(b) > maxBody:
		return "", errors.New("body too large")
	}
	var out struct {
		Token     string          `json:"access_token"`
		ExpiresIn json.RawMessage `json:"expires_in"`
	}
	if json.Unmarshal(b, &out) != nil || out.Token == "" {
		return "", errors.New("decode")
	}
	life := time.Hour // none said: an hour, as Google's are
	if e := out.ExpiresIn; len(e) > 0 && string(e) != "null" {
		s, ok := grokNum(e)
		if !ok || s <= 0 || s > 24*3600 {
			return "", errors.New("decode") // no length of time: the token's date would be made up, and a refusal held for that long
		}
		life = time.Duration(s * float64(time.Second))
	}
	g.minted.refresh, g.minted.token, g.minted.expires = refresh, out.Token, g.Now().Add(life)
	return out.Token, nil
}

func (g *Gemini) post(ctx context.Context, token, path, body string, out any) error {
	req, err := http.NewRequest("POST", g.BaseURL+path, strings.NewReader(body))
	if err != nil {
		return errors.New("request")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	err = getJSON(ctx, g.Client, req, out)
	var he *HTTPError
	if errors.As(err, &he) && (he.Status == 401 || he.Status == 403) {
		he.Refused = fingerprint(token) // the token sent, which may be one that was swapped in this round
	}
	return err
}

func (g *Gemini) Fetch(ctx context.Context, cred Cred) (Reading, error) {
	token := cred.Token
	if cred.extra["refresh"] != "" {
		t, err := g.swap(ctx, cred.Token)
		if err != nil {
			return Reading{}, err
		}
		token = t
	}
	var la map[string]json.RawMessage
	if err := g.post(ctx, token, "/v1internal:loadCodeAssist", `{"metadata":{"ideType":"GEMINI_CLI","pluginType":"GEMINI"}}`, &la); err != nil {
		return Reading{}, err
	}
	if la == nil {
		return Reading{}, errors.New("quota: the gemini answer is not an object")
	}
	var project, plan string
	_ = json.Unmarshal(la["cloudaicompanionProject"], &project)
	if project == "" {
		return Reading{}, errors.New("quota: gemini has no project")
	}
	for _, k := range []string{"paidTier", "currentTier"} {
		var t struct{ Name string }
		_ = json.Unmarshal(la[k], &t)
		if plan = strings.TrimSpace(t.Name); plan != "" {
			break
		}
	}
	body, _ := json.Marshal(map[string]string{"project": project})
	var raw json.RawMessage
	if err := g.post(ctx, token, "/v1internal:retrieveUserQuota", string(body), &raw); err != nil {
		return Reading{}, err
	}
	var buckets []json.RawMessage
	switch {
	case strings.HasPrefix(string(raw), "["):
		_ = json.Unmarshal(raw, &buckets)
	case strings.HasPrefix(string(raw), "{"):
		var o struct{ Buckets []json.RawMessage }
		if json.Unmarshal(raw, &o) != nil { // buckets of another type is not "no buckets": the last reading stays
			return Reading{}, errors.New("decode")
		}
		buckets = o.Buckets
	default:
		return Reading{}, errors.New("quota: the gemini answer is not an object")
	}
	at := g.Now().UnixMilli()
	r := Reading{Provider: "gemini", State: "ok", Plan: plan, At: at}
	seen := map[string]int{}
	for _, raw := range buckets {
		var bk struct {
			Model    string          `json:"modelId"`
			Fraction json.RawMessage `json:"remainingFraction"`
			Reset    string          `json:"resetTime"`
		}
		_ = json.Unmarshal(raw, &bk) // a field of another type only loses itself
		f, ok := grokNum(bk.Fraction)
		if bk.Model == "" || !ok {
			continue // no fraction is neither 100% used nor 0%
		}
		w := Window{Kind: "model", Label: strings.TrimPrefix(bk.Model, "gemini-"), PercentUsed: min(max((1-f)*100, 0), 100), At: at}
		if t, err := time.Parse(time.RFC3339, bk.Reset); err == nil {
			w.ResetsAt = t.UnixMilli()
		}
		if i, dup := seen[w.Label]; dup {
			if w.PercentUsed > r.Windows[i].PercentUsed {
				r.Windows[i] = w
			}
			continue
		}
		seen[w.Label] = len(r.Windows)
		r.Windows = append(r.Windows, w)
	}
	return r, nil
}
