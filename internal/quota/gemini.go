package quota

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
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
