package quota

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"lab.protype.tw/wake/nexen/hostcred"
	"lab.protype.tw/wake/nexen/usageapi"
)

// Claude reads the Claude Code login of one config directory (file and keychain, read only) and asks GET /api/oauth/usage with it.
type Claude struct {
	Home, ConfigDir, HostID string
	BaseURL                 string
	Client                  *http.Client
	reader                  hostcred.Reader
}

// NewClaude takes the keychain runner as a parameter: only the daemon's assembly passes hostcred.RunSecurity, nil means no keychain.
func NewClaude(home, configDir, hostID string, keychainRun func(ctx context.Context, service string) ([]byte, error)) *Claude {
	return &Claude{Home: home, ConfigDir: configDir, HostID: hostID, BaseURL: ClaudeBaseURL, Client: NewClient(),
		reader: hostcred.Reader{Path: configDir + "/.credentials.json", Service: ClaudeKeychainService(home, configDir), KeychainRun: keychainRun,
			Now: func() time.Time { return time.Time{} }}} // hand out expired logins too: Credential judges the date, and must say which token it was
}

// ClaudeKeychainService is the keychain item Claude Code keeps the login of a config directory under: the default one has the
// plain name, any other the name with the first eight hex digits of the SHA-256 of the directory.
func ClaudeKeychainService(home, dir string) string {
	if filepath.Clean(dir) == filepath.Join(home, ".claude") {
		return hostcred.DefaultKeychainService
	}
	sum := sha256.Sum256([]byte(dir))
	return "Claude Code-credentials-" + hex.EncodeToString(sum[:])[:8]
}

func (c *Claude) Provider() string { return "claude" }
func (c *Claude) Key() string      { return "claude:" + c.ConfigDir }

func (c *Claude) Account() (Identity, error) { return ClaudeIdentity(c.Home, c.ConfigDir, c.HostID) }

var maxTier = regexp.MustCompile(`max_(\d+x)$`)

// exitStatus is all that is repeated of a keychain error. 36 (interaction not allowed) is a daemon outside the desktop login, such as
// one first started over ssh; restarting it keeps that, since the daemon replaces itself in place.
var exitStatus = regexp.MustCompile(`exit status \d+$`)

// Credential names the account before and after reading the token: a login rewrites the account file and the credential at
// different moments, and a token must never be filed under the other account.
func (c *Claude) Credential(ctx context.Context) (Cred, error) {
	before, err := c.Account()
	if err != nil {
		return Cred{}, err
	}
	found, reasons := c.reader.Read(ctx)
	var usable []hostcred.Credential
	var last hostcred.Credential // the one that expired last
	for _, f := range found {
		if f.ExpiresAt == 0 || time.Now().Add(hostcred.ExpiryMargin).Before(time.UnixMilli(f.ExpiresAt)) { // 0: no known date, the server decides
			usable = append(usable, f)
			continue
		}
		reasons[f.Source] = hostcred.ErrExpired
		if last.AccessToken == "" || f.ExpiresAt > last.ExpiresAt {
			last = f
		}
	}
	if len(usable) == 0 {
		if err := unusable(reasons); !errors.Is(err, ErrExpired) {
			return Cred{}, err
		}
		if after, err := c.Account(); err != nil || after.AccountID != before.AccountID { // #4078: said only of the account checked
			return Cred{}, errors.New("quota: the claude login changed while reading it")
		}
		return expired(last.AccessToken)
	}
	best := usable[0]
	// shortcut: two different tokens may belong to two accounts and nothing on disk says whose is whose, so there is no reading while
	// both are valid; ask /api/oauth/profile for each if a host turns out to live in that state.
	if len(usable) > 1 && usable[1].AccessToken != best.AccessToken {
		return Cred{}, errors.New("quota: two claude logins, cannot tell whose is whose")
	}
	after, err := c.Account()
	if err != nil || after.AccountID != before.AccountID {
		return Cred{}, errors.New("quota: the claude login changed while reading it")
	}
	var doc struct {
		OAuth struct {
			SubscriptionType string `json:"subscriptionType"`
			RateLimitTier    string `json:"rateLimitTier"`
		} `json:"claudeAiOauth"`
	}
	_ = json.Unmarshal(best.Raw, &doc)
	plan := doc.OAuth.SubscriptionType
	if m := maxTier.FindStringSubmatch(doc.OAuth.RateLimitTier); m != nil {
		plan = "max_" + m[1]
	}
	return newCred(best.AccessToken, after, plan, nil), nil
}

// unusable says why neither the file nor the keychain gave a login: expired or none only when that is certain. A keychain that is
// locked or did not answer (hostcred reports it without ErrKeychainItemNotFound) may hold a good login.
func unusable(reasons map[hostcred.Source]error) error {
	file, chain := reasons[hostcred.SourceFile], reasons[hostcred.SourceKeychain]
	absent := errors.Is(chain, hostcred.ErrKeychainItemNotFound) || errors.Is(chain, hostcred.ErrNoKeychainRunner)
	switch {
	case errors.Is(chain, hostcred.ErrNoCredential) && !absent:
		msg := "quota: cannot read the keychain"
		if code := exitStatus.FindString(chain.Error()); code != "" {
			msg += ", " + code
		}
		return errors.New(msg)
	case errors.Is(file, hostcred.ErrExpired) || errors.Is(chain, hostcred.ErrExpired):
		return ErrExpired
	case absent && errors.Is(file, hostcred.ErrNoCredential):
		return ErrNoLogin
	}
	return errors.New("quota: cannot read the claude login")
}

func (c *Claude) Fetch(ctx context.Context, cred Cred) (Reading, error) {
	req, err := http.NewRequest("GET", c.BaseURL+"/api/oauth/usage", nil)
	if err != nil {
		return Reading{}, errors.New("request")
	}
	req.Header.Set("Authorization", "Bearer "+cred.Token)
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("User-Agent", usageapi.DefaultUserAgent)
	var raw map[string]json.RawMessage
	if err := getJSON(ctx, c.Client, req, &raw); err != nil {
		return Reading{}, err
	}
	at := time.Now().UnixMilli()
	r := Reading{Provider: "claude", State: "ok", Plan: cred.Plan, At: at}
	add := func(w Window, ok bool) {
		if ok {
			r.Windows = append(r.Windows, w)
		}
	}
	add(parseWindow(raw["five_hour"], "5h", "", 300, at))
	add(parseWindow(raw["seven_day"], "7d", "", 10080, at))
	n := len(r.Windows)
	var limits []json.RawMessage
	_ = json.Unmarshal(raw["limits"], &limits)
	for _, l := range limits {
		var h struct {
			Kind  string
			Scope struct {
				Model struct {
					DisplayName string `json:"display_name"`
				}
			}
		}
		if json.Unmarshal(l, &h) == nil && h.Kind == "weekly_scoped" && h.Scope.Model.DisplayName != "" {
			add(parseWindow(l, "model", h.Scope.Model.DisplayName, 10080, at))
		}
	}
	if len(r.Windows) == n {
		for _, k := range []string{"fable_weekly", "fable_seven_day", "seven_day_fable"} {
			if raw[k] != nil {
				add(parseWindow(raw[k], "model", "Fable", 10080, at))
				break
			}
		}
	}
	if b, ok := parseExtraUsage(raw["spend"], raw["extra_usage"]); ok {
		r.Balances = []Balance{b}
	}
	return r, nil
}

// parseWindow takes utilization, used_percentage or percent (0-100, more counts as 100); a missing or negative one means no window.
func parseWindow(raw json.RawMessage, kind, label string, minutes int, at int64) (Window, bool) {
	var w struct {
		Utilization    *float64
		UsedPercentage *float64 `json:"used_percentage"`
		Percent        *float64
		ResetsAt       json.RawMessage `json:"resets_at"`
	}
	if json.Unmarshal(raw, &w) != nil {
		return Window{}, false
	}
	p := firstNonNil(w.Utilization, w.UsedPercentage, w.Percent)
	if p == nil || *p < 0 {
		return Window{}, false
	}
	return Window{Kind: kind, Label: label, Minutes: minutes, PercentUsed: min(*p, 100), ResetsAt: epochMillis(w.ResetsAt), At: at}, true
}

func firstNonNil(v ...*float64) *float64 {
	for _, p := range v {
		if p != nil {
			return p
		}
	}
	return nil
}

// epochMillis reads an ISO time, epoch seconds or epoch milliseconds (above 1e10); anything else, or a time past year 5000, is 0.
func epochMillis(raw json.RawMessage) int64 {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(s)); err == nil {
			return t.UnixMilli()
		}
		return 0
	}
	var f float64
	if json.Unmarshal(raw, &f) != nil || f <= 0 || f > 1e14 {
		return 0
	}
	if f > 1e10 {
		return int64(f)
	}
	return int64(f * 1000)
}

// parseExtraUsage prefers spend{enabled, used, limit, balance}, falls back to the older extra_usage; disabled with no balance is none.
func parseExtraUsage(spend, legacy json.RawMessage) (Balance, bool) {
	type money struct {
		AmountMinor *float64 `json:"amount_minor"`
		Currency    string
		Exponent    *int
	}
	var s struct {
		Enabled              bool
		Used, Limit, Balance *money
	}
	b := Balance{Kind: "extra_usage"}
	amount := func(m *money) *float64 {
		if m == nil || m.AmountMinor == nil {
			return nil
		}
		e := 2
		if m.Exponent != nil {
			e = *m.Exponent
		}
		if e < 0 || e > 6 {
			return nil
		}
		if m.Currency != "" {
			b.Currency = m.Currency
		}
		v := *m.AmountMinor / math.Pow10(e)
		return &v
	}
	if json.Unmarshal(spend, &s) == nil && (s.Enabled || s.Balance != nil) && (s.Used != nil || s.Limit != nil || s.Balance != nil) {
		b.Used, b.Limit, b.Remaining = amount(s.Used), amount(s.Limit), amount(s.Balance)
		return b, b.Used != nil || b.Limit != nil || b.Remaining != nil
	}
	if spend != nil && string(spend) != "null" {
		return Balance{}, false // spend is the newer shape: when it is there, the older one is not looked at
	}
	var l struct {
		IsEnabled     bool     `json:"is_enabled"`
		MonthlyLimit  *float64 `json:"monthly_limit"`
		UsedCredits   *float64 `json:"used_credits"`
		Currency      string
		DecimalPlaces *int `json:"decimal_places"`
	}
	if json.Unmarshal(legacy, &l) != nil || !l.IsEnabled {
		return Balance{}, false
	}
	e := 2
	if l.DecimalPlaces != nil {
		e = *l.DecimalPlaces
	}
	if e < 0 || e > 6 {
		return Balance{}, false
	}
	conv := func(p *float64) *float64 {
		if p == nil {
			return nil
		}
		v := *p / math.Pow10(e)
		return &v
	}
	b.Used, b.Limit, b.Currency = conv(l.UsedCredits), conv(l.MonthlyLimit), l.Currency
	return b, b.Used != nil || b.Limit != nil
}
