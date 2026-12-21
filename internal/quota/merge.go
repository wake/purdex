package quota

import (
	"encoding/json"
	"math"
)

// sameWindow is the window key.
func sameWindow(a, b Window) bool {
	return a.Kind == b.Kind && a.Label == b.Label && a.Minutes == b.Minutes
}

// MergePoll folds a poll's reading into the stored one. A poll that did not succeed only changes the state (the old numbers stay,
// except that an api_key account has no windows). A successful poll replaces the whole set, but keeps a window a statusLine read
// after the request began: the response may be older than that.
func MergePoll(old, poll Reading, startedAt int64) Reading {
	if poll.State != "ok" {
		out := old
		if out.Provider == "" {
			out.Provider, out.AccountID, out.Label = poll.Provider, poll.AccountID, poll.Label
		}
		out.State = poll.State
		if poll.State == "api_key" {
			out.Windows = nil
		}
		return out
	}
	out := poll
	out.Windows = append([]Window(nil), poll.Windows...)
	for _, ow := range old.Windows {
		if ow.At <= startedAt {
			continue
		}
		replaced := false
		for i, nw := range out.Windows {
			if sameWindow(ow, nw) {
				out.Windows[i], replaced = ow, true
				break
			}
		}
		if !replaced {
			out.Windows = append(out.Windows, ow)
		}
	}
	return out
}

// MergeStatusline folds the windows of one statusLine into the stored reading and says whether a visible value changed. Claude Code
// redraws with the last numbers it had, so a window is only taken when it is not older than the stored one. The state is left alone
// (a redraw must not wash out login_expired), except that a new number ends login_stale: the CLI it was waiting for has run.
func MergeStatusline(old Reading, w []Window) (Reading, bool) {
	out := old
	out.Windows = append([]Window(nil), old.Windows...)
	if out.State == "" {
		out.State = "ok"
	}
	changed := false
	for _, nw := range w {
		if math.IsNaN(nw.PercentUsed) {
			continue
		}
		nw.PercentUsed = math.Min(100, math.Max(0, nw.PercentUsed))
		i := -1
		for j, ow := range out.Windows {
			if sameWindow(ow, nw) {
				i = j
				break
			}
		}
		if i < 0 {
			out.Windows = append(out.Windows, nw)
			changed = true
		} else {
			ow := out.Windows[i]
			d := nw.ResetsAt - ow.ResetsAt
			switch {
			case d < -60_000:
				continue // an earlier window than the one we have
			case d <= 60_000 && nw.PercentUsed < ow.PercentUsed:
				continue
			case d <= 60_000 && nw.PercentUsed == ow.PercentUsed:
				out.Windows[i].At = nw.At
			default:
				out.Windows[i] = nw
				changed = true
			}
		}
		if nw.At > out.At {
			out.At = nw.At
		}
	}
	if changed && out.State == "login_stale" {
		out.State = "ok"
	}
	return out, changed
}

// Same compares everything except the reading times.
func Same(a, b Reading) bool {
	strip := func(r Reading) []byte {
		r.At = 0
		r.Windows = append([]Window(nil), r.Windows...)
		for i := range r.Windows {
			r.Windows[i].At = 0
		}
		b, _ := json.Marshal(r)
		return b
	}
	return string(strip(a)) == string(strip(b))
}
