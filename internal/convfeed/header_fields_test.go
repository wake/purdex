package convfeed

import (
	"reflect"
	"testing"

	"github.com/wake/purdex/internal/convmodel"
)

// headerSpec is what headerNorm reports; every Header / Settings call allocates fresh values from it.
type headerSpec struct {
	tokens, window, resets  int64
	percent, used           float64
	extraLimit, hasSettings bool
	mode, approval, sandbox string
}

var baseSpec = headerSpec{
	tokens: 100, window: 1000, percent: 10, used: 12.5, resets: 1791378000000,
	hasSettings: true, mode: "plan", approval: "on-request", sandbox: "read-only",
}

type headerNorm struct {
	*fakeNorm
	spec headerSpec
}

func (h *headerNorm) Header() (string, *convmodel.Usage, []convmodel.Queued) {
	s := h.spec
	u := &convmodel.Usage{
		Context:    &convmodel.Context{Tokens: &s.tokens, Window: &s.window, Percent: &s.percent},
		RateLimits: []convmodel.RateLimit{{Kind: "7d", PercentUsed: s.used, ResetsAt: &s.resets}},
	}
	if s.extraLimit {
		u.RateLimits = append(u.RateLimits, convmodel.RateLimit{Kind: "5h"})
	}
	return "", u, nil
}

func (h *headerNorm) Settings() *convmodel.Settings {
	if !h.spec.hasSettings {
		return nil
	}
	return &convmodel.Settings{Mode: h.spec.mode, Approval: h.spec.approval, Sandbox: h.spec.sandbox}
}

// headerEntry is an entry already read once with spec, and a refresh that reads the same file again.
func headerEntry(t *testing.T, spec headerSpec) (*Entry, *headerNorm, func()) {
	t.Helper()
	n := &headerNorm{spec: spec}
	e := newEntry("s1", func(string) Normalizer {
		n.fakeNorm = &fakeNorm{}
		return n
	})
	s := src(newMem([]byte("one")), "a", false)
	again := func() { refresh(t, e, s) }
	again()
	return e, n, again
}

func TestHeader_EachFieldMovesTheRevision(t *testing.T) {
	for name, change := range map[string]func(*headerSpec){
		"context.tokens":   func(s *headerSpec) { s.tokens++ },
		"context.window":   func(s *headerSpec) { s.window++ },
		"context.percent":  func(s *headerSpec) { s.percent++ },
		"percent_used":     func(s *headerSpec) { s.used++ },
		"resets_at":        func(s *headerSpec) { s.resets++ },
		"one more limit":   func(s *headerSpec) { s.extraLimit = true },
		"settings.mode":    func(s *headerSpec) { s.mode = "default" },
		"approval":         func(s *headerSpec) { s.approval = "never" },
		"sandbox":          func(s *headerSpec) { s.sandbox = "danger-full-access" },
		"settings appears": func(s *headerSpec) { s.hasSettings = true },
	} {
		t.Run(name, func(t *testing.T) {
			start := baseSpec
			start.hasSettings = name != "settings appears"
			e, n, again := headerEntry(t, start)
			before := e.Revision()
			change(&n.spec)
			again()
			if got := e.Revision(); got != before+1 || !e.HeaderChangedSince(before) {
				t.Fatalf("revision %d -> %d, header changed %v", before, got, e.HeaderChangedSince(before))
			}
		})
	}
}

func TestHeader_EqualValuesDoNotMoveTheRevision(t *testing.T) {
	e, n, again := headerEntry(t, baseSpec)
	before := e.Revision()
	again()
	if got := e.Revision(); got != before {
		t.Fatalf("revision %d -> %d with equal values", before, got)
	}

	_, wantUsage, _ := n.Header()
	wantSettings := n.Settings()
	held, inc := e.Header(), e.Increment(e.Epoch(), before)
	n.spec.tokens, n.spec.used, n.spec.sandbox = 999, 99, "changed"
	again()
	for _, h := range []Header{held, inc.Header} {
		if !reflect.DeepEqual(h.Usage, wantUsage) || !reflect.DeepEqual(h.Settings, wantSettings) {
			t.Fatalf("a header handed out earlier changed: %+v %+v", h.Usage, h.Settings)
		}
	}
}

func TestHeader_NewEpochForgetsSettings(t *testing.T) {
	e, n, _ := headerEntry(t, baseSpec)
	if e.Header().Settings == nil {
		t.Fatal("no settings to forget")
	}
	n.spec.hasSettings = false
	if res := refresh(t, e, src(newMem([]byte("other")), "b", false)); !res.Reset {
		t.Fatal("the replaced file did not reset")
	}
	if s := e.Header().Settings; s != nil {
		t.Fatalf("settings = %+v, want none", s)
	}

	// the refresh above also overwrites them; the reset itself must leave none
	e, _, _ = headerEntry(t, baseSpec)
	e.newEpoch()
	if s := e.Header().Settings; s != nil {
		t.Fatalf("settings after the reset = %+v, want none", s)
	}
}
