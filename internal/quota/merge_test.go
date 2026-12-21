package quota

import (
	"encoding/json"
	"math"
	"testing"

	"github.com/stretchr/testify/assert"
)

func w(kind string, minutes int, pct float64, resets, at int64) Window {
	return Window{Kind: kind, Minutes: minutes, PercentUsed: pct, ResetsAt: resets, At: at}
}

func TestAccountKeyAndKindOf(t *testing.T) {
	k := AccountKey("claude", "u/o")
	assert.Len(t, k, 16)
	assert.Equal(t, k, AccountKey("claude", "u/o"))
	assert.NotEqual(t, k, AccountKey("codex", "u/o"))
	for min, want := range map[int]string{300: "5h", 301: "5h", 299: "5h", 10080: "7d", 43201: "30d", 120: "other", 303: "other"} {
		assert.Equal(t, want, KindOf(min), "%d", min)
	}
}

func TestMergePoll_ReplacesWholeSet(t *testing.T) {
	old := Reading{Provider: "claude", State: "ok", Plan: "pro", Windows: []Window{w("5h", 300, 10, 1000, 50)}}
	poll := Reading{Provider: "claude", State: "ok", Plan: "max", At: 200, Windows: []Window{w("7d", 10080, 40, 9000, 200)}}
	got := MergePoll(old, poll, 100)
	assert.Equal(t, poll, got, "an old window older than the request is gone, the plan is the new one")
}

func TestMergePoll_KeepsWindowNewerThanRequestStart(t *testing.T) {
	old := Reading{Provider: "claude", State: "ok", Windows: []Window{w("7d", 10080, 55, 9000, 150)}}
	for name, poll := range map[string]Reading{
		"same key in the response": {Provider: "claude", State: "ok", Windows: []Window{w("7d", 10080, 40, 9000, 200)}},
		"key missing":              {Provider: "claude", State: "ok", Windows: []Window{w("5h", 300, 5, 1, 200)}},
	} {
		got := MergePoll(old, poll, 100)
		var seven *Window
		for i := range got.Windows {
			if got.Windows[i].Kind == "7d" {
				seven = &got.Windows[i]
			}
		}
		if assert.NotNil(t, seven, name) {
			assert.Equal(t, 55.0, seven.PercentUsed, name)
		}
	}
}

func TestMergePoll_BalancesAndPlanTakeTheNewValue(t *testing.T) {
	u := 1.0
	old := Reading{Provider: "claude", State: "ok", Plan: "pro", Balances: []Balance{{Kind: "credits", Used: &u}}}
	got := MergePoll(old, Reading{Provider: "claude", State: "ok", Plan: "max"}, 0)
	assert.Equal(t, "max", got.Plan)
	assert.Empty(t, got.Balances)
}

func TestMergePoll_FailureKeepsReadingChangesState(t *testing.T) {
	u := 2.0
	old := Reading{Provider: "claude", AccountID: "a", State: "ok", Plan: "pro", At: 77, Windows: []Window{w("5h", 300, 10, 1000, 50)}, Balances: []Balance{{Kind: "credits", Used: &u}}}
	got := MergePoll(old, Reading{Provider: "claude", State: "login_expired", Plan: "x", At: 999}, 0)
	want := old
	want.State = "login_expired"
	assert.Equal(t, want, got)

	got = MergePoll(old, Reading{Provider: "claude", State: "api_key"}, 0)
	assert.Equal(t, "api_key", got.State)
	assert.Empty(t, got.Windows)
	assert.Equal(t, int64(77), got.At)
}

func TestMergeStatusline(t *testing.T) {
	base := func() Reading {
		return Reading{Provider: "claude", State: "login_expired", At: 10, Windows: []Window{w("5h", 300, 50, 100_000, 10), w("7d", 10080, 20, 900_000, 10)}}
	}
	cases := []struct {
		name    string
		in      Window
		changed bool
		pct     float64 // expected 5h percent after, 0 = not checked
		resets  int64
		at      int64
	}{
		{"reset more than 60s earlier is dropped", w("5h", 300, 90, 39_000, 20), false, 50, 100_000, 10},
		{"within 60s and lower is dropped", w("5h", 300, 40, 100_500, 20), false, 50, 100_000, 10},
		{"within 60s and equal only moves At", w("5h", 300, 50, 100_500, 20), false, 50, 100_000, 20},
		{"within 60s and higher is taken", w("5h", 300, 60, 100_500, 20), true, 60, 100_500, 20},
		{"later reset is taken even if lower", w("5h", 300, 5, 200_000, 20), true, 5, 200_000, 20},
	}
	for _, c := range cases {
		got, changed := MergeStatusline(base(), []Window{c.in})
		assert.Equal(t, c.changed, changed, c.name)
		assert.Equal(t, c.pct, got.Windows[0].PercentUsed, c.name)
		assert.Equal(t, c.resets, got.Windows[0].ResetsAt, c.name)
		assert.Equal(t, c.at, got.Windows[0].At, c.name)
		assert.Equal(t, "login_expired", got.State, c.name+": the state is not touched")
		assert.Equal(t, base().Windows[1], got.Windows[1], c.name+": other windows stay")
	}
}

// A new number means the CLI has run, which is what a stale login was waiting for; a redraw of the old one does not.
func TestMergeStatusline_NewNumberEndsStale(t *testing.T) {
	stale := Reading{Provider: "claude", State: "login_stale", At: 10, Windows: []Window{w("5h", 300, 50, 100_000, 10)}}
	for _, c := range []struct {
		in   Window
		want string
	}{
		{w("5h", 300, 60, 100_000, 20), "ok"}, {w("5h", 300, 5, 200_000, 20), "ok"}, {w("7d", 10080, 3, 900_000, 20), "ok"},
		{w("5h", 300, 50, 100_000, 20), "login_stale"}, {w("5h", 300, 40, 100_000, 20), "login_stale"},
	} {
		got, _ := MergeStatusline(stale, []Window{c.in})
		assert.Equal(t, c.want, got.State, c.in)
	}
}

func TestMergeStatusline_NewWindowAndFreshReading(t *testing.T) {
	got, changed := MergeStatusline(Reading{}, []Window{w("5h", 300, 12, 1000, 5)})
	assert.True(t, changed)
	assert.Equal(t, "ok", got.State)
	assert.Equal(t, int64(5), got.At)
	got, changed = MergeStatusline(got, []Window{w("7d", 10080, 3, 5000, 6)})
	assert.True(t, changed)
	assert.Len(t, got.Windows, 2)
}

func TestMergeStatusline_ClampsAndDropsNaN(t *testing.T) {
	got, _ := MergeStatusline(Reading{}, []Window{w("5h", 300, 140, 1000, 5), w("7d", 10080, -3, 1000, 5), w("30d", 43200, math.NaN(), 1000, 5)})
	assert.Len(t, got.Windows, 2)
	assert.Equal(t, 100.0, got.Windows[0].PercentUsed)
	assert.Equal(t, 0.0, got.Windows[1].PercentUsed)
}

func TestSame_IgnoresAtOnly(t *testing.T) {
	a := Reading{Provider: "claude", State: "ok", At: 1, Windows: []Window{w("5h", 300, 10, 100, 1)}}
	b := a
	b.At, b.Windows = 2, []Window{w("5h", 300, 10, 100, 2)}
	assert.True(t, Same(a, b))
	b.Windows = []Window{w("5h", 300, 11, 100, 2)}
	assert.False(t, Same(a, b))
}

func TestReadingJSON_OmitsAbsentFields(t *testing.T) {
	b, _ := json.Marshal(Reading{Provider: "claude", AccountID: "abc", State: "ok"})
	assert.Equal(t, `{"provider":"claude","account_id":"abc","state":"ok"}`, string(b))
}
