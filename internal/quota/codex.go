package quota

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Codex reads <CodexHome>/auth.json (read only) and asks GET /backend-api/wham/usage with it.
type Codex struct {
	CodexHome, HostID string
	BaseURL           string
	Client            *http.Client
}

func NewCodex(codexHome, hostID string) *Codex {
	return &Codex{CodexHome: codexHome, HostID: hostID, BaseURL: CodexBaseURL, Client: NewClient()}
}

func (c *Codex) Provider() string { return "codex" }

type codexAuth struct {
	AuthMode     string `json:"auth_mode"`
	OpenAIAPIKey string `json:"OPENAI_API_KEY"`
	Tokens       struct {
		AccessToken string `json:"access_token"`
		IDToken     string `json:"id_token"`
		AccountID   string `json:"account_id"`
	} `json:"tokens"`
}

// read says what auth.json holds: an account (ChatGPT login or API key) or ErrNoLogin (another error: it cannot tell). The caller sees the token only through
// Credential.
func (c *Codex) read() (a codexAuth, apiKey bool, err error) {
	b, err := os.ReadFile(filepath.Join(c.CodexHome, "auth.json"))
	if errors.Is(err, os.ErrNotExist) {
		return a, false, ErrNoLogin
	}
	if err != nil || json.Unmarshal(b, &a) != nil {
		return a, false, errors.New("quota: cannot read the codex login")
	}
	switch {
	case a.AuthMode == "apikey" || (a.Tokens.AccessToken == "" && a.OpenAIAPIKey != ""):
		return a, true, nil
	case a.Tokens.AccessToken != "" && (a.AuthMode == "chatgpt" || a.AuthMode == "chatgptAuthTokens" || a.AuthMode == ""):
		return a, false, nil
	}
	return a, false, ErrNoLogin
}

func (c *Codex) identity(a codexAuth) Identity {
	id := Identity{AccountID: AccountKey("codex", "host:"+c.HostID+":"+c.CodexHome)}
	if a.Tokens.AccountID != "" {
		id.AccountID = AccountKey("codex", a.Tokens.AccountID)
	}
	var claims struct{ Email string }
	if jwtClaims(a.Tokens.IDToken, &claims) {
		id.Label = claims.Email
	}
	return id
}

func (c *Codex) Account() (Identity, error) {
	a, _, err := c.read()
	if err != nil {
		return Identity{}, err
	}
	return c.identity(a), nil
}

func (c *Codex) Credential(context.Context) (Cred, error) {
	a, apiKey, err := c.read()
	if err != nil {
		return Cred{}, err
	}
	if apiKey {
		return Cred{}, ErrAPIKey
	}
	var claims struct{ Exp int64 }
	if jwtClaims(a.Tokens.AccessToken, &claims) && claims.Exp > 0 && claims.Exp <= time.Now().Unix() {
		return Cred{}, ErrExpired
	}
	return newCred(a.Tokens.AccessToken, c.identity(a), "", map[string]string{"account_id": a.Tokens.AccountID}), nil
}

// jwtClaims decodes the payload of a JWT without checking its signature: the claims are only used for a label and an expiry.
func jwtClaims(token string, out any) bool {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return false
	}
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	return err == nil && json.Unmarshal(b, out) == nil
}

func (c *Codex) Fetch(ctx context.Context, cred Cred) (Reading, error) {
	req, err := http.NewRequest("GET", c.BaseURL+"/backend-api/wham/usage", nil)
	if err != nil {
		return Reading{}, errors.New("request")
	}
	req.Header.Set("Authorization", "Bearer "+cred.Token)
	if id := cred.extra["account_id"]; id != "" {
		req.Header.Set("ChatGPT-Account-Id", id)
	}
	req.Header.Set("User-Agent", "purdex")
	req.Header.Set("Accept", "application/json")
	var raw struct {
		PlanType  string `json:"plan_type"`
		RateLimit struct {
			Primary   json.RawMessage `json:"primary_window"`
			Secondary json.RawMessage `json:"secondary_window"`
		} `json:"rate_limit"`
		Credits struct {
			HasCredits bool            `json:"has_credits"`
			Unlimited  bool            `json:"unlimited"`
			Balance    json.RawMessage `json:"balance"`
		} `json:"credits"`
		SpendControl struct {
			IndividualLimit struct {
				RemainingPercent *float64 `json:"remaining_percent"`
			} `json:"individual_limit"`
		} `json:"spend_control"`
	}
	if err := getJSON(ctx, c.Client, req, &raw); err != nil {
		return Reading{}, err
	}
	at := time.Now().UnixMilli()
	r := Reading{Provider: "codex", State: "ok", Plan: raw.PlanType, At: at}
	for _, w := range []json.RawMessage{raw.RateLimit.Primary, raw.RateLimit.Secondary} {
		var in struct {
			UsedPercent *float64 `json:"used_percent"`
			WindowSecs  int      `json:"limit_window_seconds"`
			ResetAt     int64    `json:"reset_at"`
		}
		if json.Unmarshal(w, &in) != nil || in.UsedPercent == nil || *in.UsedPercent < 0 {
			continue // null, malformed or negative: only that window goes
		}
		m := in.WindowSecs / 60
		r.Windows = append(r.Windows, Window{Kind: KindOf(m), Minutes: m, PercentUsed: min(*in.UsedPercent, 100), ResetsAt: in.ResetAt * 1000, At: at})
	}
	if p := raw.SpendControl.IndividualLimit.RemainingPercent; len(r.Windows) == 0 && p != nil && *p >= 0 && *p <= 100 {
		r.Windows = []Window{{Kind: "30d", Minutes: 43200, PercentUsed: 100 - *p, At: at}}
	}
	if raw.Credits.HasCredits || raw.Credits.Unlimited {
		b := Balance{Kind: "credits", Unlimited: raw.Credits.Unlimited}
		if s := strings.Trim(string(raw.Credits.Balance), `"`); s != "" && s != "null" {
			if v, err := strconv.ParseFloat(s, 64); err == nil {
				b.Remaining = &v
			}
		}
		r.Balances = []Balance{b}
	}
	return r, nil
}
