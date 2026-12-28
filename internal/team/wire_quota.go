package team

// ---- #2062: the per-session relay quota, retired in phase 7. Only the shape the displays carry is left: the numbers
// are always 0 and nothing stores or sets them (docs/specs/2026-10-09-relay-quota-spec-plan.md). ----

// RelayQuota is the pair of numbers plus Rev; always present on the displays that carry it and always 0.
type RelayQuota struct {
	SelfLeft       int   `json:"self_left"`
	MemberPoolLeft int   `json:"member_pool_left"`
	Rev            int64 `json:"rev"`
}

// SessionQuota is one row of UnattendedView.Quotas: a live session of the host and its chain's numbers.
type SessionQuota struct {
	SessionID     string `json:"session_id"`
	RootSessionID string `json:"root_session_id"`
	Title         string `json:"title,omitempty"`
	Address       string `json:"address"`
	IsLead        bool   `json:"is_lead"`
	RelayQuota
}
