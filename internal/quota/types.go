// Package quota holds the shape of a provider's usage reading (the JSON GET /api/quota serves), the rules that merge readings from
// the poller and from Claude Code's statusLine, and how a statusLine and a login are read (quota spec §3). It holds no secrets: an
// account is only ever named by its AccountKey.
package quota

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

// Reading is one account's usage at one provider. Fields without a value are not written.
type Reading struct {
	Provider  string    `json:"provider"`        // claude | codex | gemini | grok | opencode
	AccountID string    `json:"account_id"`      // AccountKey: the same account has the same id on every host
	Label     string    `json:"label,omitempty"` // email
	Plan      string    `json:"plan,omitempty"`
	State     string    `json:"state"` // ok | login_stale (expired by its own date, the server was not asked) | login_expired (the server refused it) | login_unreadable | rate_limited | error | api_key
	Windows   []Window  `json:"windows,omitempty"`
	Balances  []Balance `json:"balances,omitempty"`
	At        int64     `json:"at,omitempty"`       // last successful reading, unix milliseconds
	Selected  bool      `json:"selected,omitempty"` // the account the host's new sessions use; set on the copy GET serves, never stored
}

// Window is one usage window. Its key is (Kind, Label, Minutes).
type Window struct {
	Kind        string  `json:"kind"` // 5h | 7d | 30d | model | other
	Label       string  `json:"label,omitempty"`
	Minutes     int     `json:"minutes,omitempty"`
	PercentUsed float64 `json:"percent_used"` // 0-100
	ResetsAt    int64   `json:"resets_at,omitempty"`
	At          int64   `json:"at"` // when this window was read, unix milliseconds
}

// Balance is money or credits next to the windows.
type Balance struct {
	Kind      string   `json:"kind"` // extra_usage | credits | spend_today
	Used      *float64 `json:"used,omitempty"`
	Limit     *float64 `json:"limit,omitempty"`
	Remaining *float64 `json:"remaining,omitempty"`
	Currency  string   `json:"currency,omitempty"`
	Unlimited bool     `json:"unlimited,omitempty"`
}

// StatuslineKey is where the quota module registers itself in the service registry; the agent module looks it up on each statusLine
// post (it cannot import the module).
const StatuslineKey = "quota.statusline"

// PlansKey is where the quota module registers its Plans() map[string]string (account_id -> plan); the accounts module fills its list from it.
const PlansKey = "quota.plans"

// StatuslineSink takes the raw statusLine JSON Claude Code sends.
type StatuslineSink interface{ ObserveStatusline(raw json.RawMessage) }

// AccountKey names an account without revealing the provider's own identifier: sha256("<provider>:<stable>"), first 16 hex.
func AccountKey(provider, stable string) string {
	sum := sha256.Sum256([]byte(provider + ":" + stable))
	return hex.EncodeToString(sum[:])[:16]
}

// KindOf classifies a window by its length (within a minute of 5 hours, 7 days or 30 days); windows are told apart by length only.
func KindOf(minutes int) string {
	for _, k := range []struct {
		kind string
		min  int
	}{{"5h", 300}, {"7d", 10080}, {"30d", 43200}} {
		if minutes >= k.min-1 && minutes <= k.min+1 {
			return k.kind
		}
	}
	return "other"
}
