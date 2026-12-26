package quota

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Grok reads <GrokHome>/auth.json (read only) and asks GET /v1/billing with it. It never runs the grok CLI.
type Grok struct {
	GrokHome, HostID string
	BaseURL          string
	Client           *http.Client
}

func NewGrok(grokHome, hostID string) *Grok {
	return &Grok{GrokHome: grokHome, HostID: hostID, BaseURL: GrokBaseURL, Client: NewClient()}
}

func (g *Grok) Provider() string { return "grok" }
func (g *Grok) Key() string      { return "grok" }

const grokIssuer = "https://auth.x.ai"

type grokEntry struct {
	Key       string `json:"key"`
	UserID    string `json:"user_id"`
	TeamID    string `json:"team_id"`
	Email     string `json:"email"`
	ExpiresAt string `json:"expires_at"`
}

// expired is true only for an expiry that parses and has passed; one that does not parse is sent as is and the server decides.
func (e grokEntry) expired() bool {
	t, err := time.Parse(time.RFC3339, e.ExpiresAt)
	return err == nil && !t.After(time.Now())
}

// read picks the entry for the default xAI issuer (and its "::" variants): the first by key that has a token and is not expired, else the first
// with a token. Other issuers and the Cursor session are not used (xAI billing refuses them).
func (g *Grok) read() (grokEntry, error) {
	b, err := os.ReadFile(filepath.Join(g.GrokHome, "auth.json"))
	if errors.Is(err, os.ErrNotExist) {
		return grokEntry{}, ErrNoLogin
	}
	var raw map[string]json.RawMessage
	if err != nil || json.Unmarshal(b, &raw) != nil || raw == nil { // nil: the file says null
		return grokEntry{}, errors.New("quota: cannot read the grok login")
	}
	keys := make([]string, 0, len(raw))
	for k := range raw {
		if k == grokIssuer || strings.HasPrefix(k, grokIssuer+"::") {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var first *grokEntry
	for _, k := range keys {
		var e grokEntry
		_ = json.Unmarshal(raw[k], &e) // a field of another type only loses itself
		if e.Key == "" {
			continue
		}
		if !e.expired() {
			return e, nil
		}
		if first == nil {
			first = &e
		}
	}
	if first == nil {
		return grokEntry{}, ErrNoLogin
	}
	return *first, nil
}

func (g *Grok) identity(e grokEntry) Identity {
	stable := "host:" + g.HostID + ":" + g.GrokHome
	if e.UserID != "" {
		stable = e.UserID + "/" + e.TeamID
	}
	return Identity{AccountID: AccountKey("grok", stable), Label: e.Email}
}

func (g *Grok) Account() (Identity, error) {
	e, err := g.read()
	if err != nil {
		return Identity{}, err
	}
	return g.identity(e), nil
}

func (g *Grok) Credential(context.Context) (Cred, error) {
	e, err := g.read()
	if err != nil {
		return Cred{}, err
	}
	if e.expired() {
		return expired(e.Key)
	}
	return newCred(e.Key, g.identity(e), "", map[string]string{"user_id": e.UserID}), nil
}

type grokMoney struct {
	Val json.RawMessage `json:"val"`
}

// grokNum reads a number or a numeric string. The numbers stay raw until here: a *float64 that meets another type is left pointing at 0.
func grokNum(raw json.RawMessage) (float64, bool) {
	v, err := strconv.ParseFloat(strings.Trim(string(raw), `"`), 64)
	return v, err == nil && !math.IsNaN(v) && !math.IsInf(v, 0)
}

type grokBilling struct {
	CreditUsagePercent json.RawMessage `json:"creditUsagePercent"`
	CurrentPeriod      struct {
		Type string `json:"type"`
		End  string `json:"end"`
	} `json:"currentPeriod"`
	BillingPeriodEnd string    `json:"billingPeriodEnd"`
	SubscriptionTier string    `json:"subscriptionTier"`
	MonthlyLimit     grokMoney `json:"monthlyLimit"`
	Used             grokMoney `json:"used"`
}

func (g *Grok) billing(ctx context.Context, cred Cred, path string) (grokBilling, error) {
	req, err := http.NewRequest("GET", g.BaseURL+path, nil)
	if err != nil {
		return grokBilling{}, errors.New("request")
	}
	req.Header.Set("Authorization", "Bearer "+cred.Token)
	req.Header.Set("X-XAI-Token-Auth", "xai-grok-cli")
	if id := cred.extra["user_id"]; id != "" {
		req.Header.Set("x-userid", id)
	}
	req.Header.Set("Accept", "application/json")
	var raw map[string]json.RawMessage
	if err := getJSON(ctx, g.Client, req, &raw); err != nil {
		return grokBilling{}, err
	}
	if raw == nil {
		return grokBilling{}, errors.New("quota: the grok answer is not an object")
	}
	body := raw["config"] // the content is either in there or flat
	if len(body) == 0 || string(body) == "null" {
		body, _ = json.Marshal(raw)
	}
	var b grokBilling
	_ = json.Unmarshal(body, &b) // a field of another type only loses itself
	return b, nil
}

// window turns one billing view into a window by the credit percent, else the monthly budget; false when it holds neither.
func (b grokBilling) window(at int64) (Window, bool) {
	end := b.CurrentPeriod.End
	if end == "" {
		end = b.BillingPeriodEnd
	}
	var resets int64
	if t, err := time.Parse(time.RFC3339, end); err == nil {
		resets = t.UnixMilli()
	}
	if p, ok := grokNum(b.CreditUsagePercent); ok && p >= 0 {
		if b.CurrentPeriod.Type == "USAGE_PERIOD_TYPE_MONTHLY" {
			return Window{Kind: "30d", Minutes: 43200, PercentUsed: min(p, 100), ResetsAt: resets, At: at}, true
		}
		return Window{Kind: "7d", Minutes: 10080, PercentUsed: min(p, 100), ResetsAt: resets, At: at}, true
	}
	limit, ok1 := grokNum(b.MonthlyLimit.Val)
	used, ok2 := grokNum(b.Used.Val)
	if ok1 && ok2 && limit > 0 {
		return Window{Kind: "30d", Minutes: 43200, PercentUsed: min(max(used/limit*100, 0), 100), ResetsAt: resets, At: at}, true
	}
	return Window{}, false
}

func grokPlan(tier string) string {
	return strings.ToLower(strings.TrimPrefix(strings.TrimSpace(tier), "SUBSCRIPTION_TIER_"))
}

func (g *Grok) Fetch(ctx context.Context, cred Cred) (Reading, error) {
	at := time.Now().UnixMilli()
	r := Reading{Provider: "grok", State: "ok", At: at}
	b, err := g.billing(ctx, cred, "/v1/billing?format=credits")
	if err != nil {
		return Reading{}, err
	}
	r.Plan = grokPlan(b.SubscriptionTier)
	if w, ok := b.window(at); ok {
		r.Windows = []Window{w}
		return r, nil
	}
	// Some accounts show their monthly budget only in the default view. A failure there is the answer, not "no quota".
	b2, err := g.billing(ctx, cred, "/v1/billing")
	if err != nil {
		return Reading{}, err
	}
	if r.Plan == "" {
		r.Plan = grokPlan(b2.SubscriptionTier)
	}
	if w, ok := b2.window(at); ok {
		r.Windows = []Window{w}
	}
	return r, nil
}
