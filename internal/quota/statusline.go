package quota

import (
	"encoding/json"
	"strings"
)

// Statusline is what the quota module takes from one statusLine post.
type Statusline struct {
	SessionID string
	ConfigDir string
	Windows   []Window
}

// ParseStatusline reads session_id, the config directory (the part of transcript_path before its last "/projects/") and the
// rate_limits windows, each stamped with now (unix milliseconds). It says false when there is no directory or no usable window; a
// window that is malformed, or whose reset has passed (an idle session redraws it for hours), is dropped on its own.
func ParseStatusline(raw json.RawMessage, now int64) (Statusline, bool) {
	var in struct {
		SessionID      string `json:"session_id"`
		TranscriptPath string `json:"transcript_path"`
		RateLimits     struct {
			FiveHour json.RawMessage `json:"five_hour"`
			SevenDay json.RawMessage `json:"seven_day"`
		} `json:"rate_limits"`
	}
	if json.Unmarshal(raw, &in) != nil {
		return Statusline{}, false
	}
	i := strings.LastIndex(in.TranscriptPath, "/projects/")
	if i <= 0 {
		return Statusline{}, false
	}
	out := Statusline{SessionID: in.SessionID, ConfigDir: in.TranscriptPath[:i]}
	for _, s := range []struct {
		kind    string
		minutes int
		raw     json.RawMessage
	}{{"5h", 300, in.RateLimits.FiveHour}, {"7d", 10080, in.RateLimits.SevenDay}} {
		var v struct {
			Used   *float64 `json:"used_percentage"`
			Resets *float64 `json:"resets_at"` // epoch seconds
		}
		if json.Unmarshal(s.raw, &v) != nil || v.Used == nil || v.Resets == nil || int64(*v.Resets*1000) <= now {
			continue
		}
		out.Windows = append(out.Windows, Window{Kind: s.kind, Minutes: s.minutes, PercentUsed: *v.Used, ResetsAt: int64(*v.Resets * 1000), At: now})
	}
	return out, len(out.Windows) > 0
}
