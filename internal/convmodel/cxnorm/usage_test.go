package cxnorm_test

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/quota"
)

func turnCtx(payload string) string { return row(1, "turn_context", payload) }

// tokens is a token_count row; info and limits are JSON values.
func tokens(sec int, info, limits string) string {
	return ev(sec, fmt.Sprintf(`{"type":"token_count","info":%s,"rate_limits":%s}`, info, limits))
}

// counted is an info with a cumulative and a last output count.
func counted(total, last int64) string {
	return fmt.Sprintf(`{"total_token_usage":{"output_tokens":%d},"last_token_usage":{"output_tokens":%d}}`, total, last)
}

// head is the header's usage and settings as JSON.
func head(t *testing.T, f *feeder) string {
	t.Helper()
	_, u, _ := f.n.Header()
	return marshal(t, []any{u, f.n.Settings()})
}

func marshal(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestTurnContext(t *testing.T) {
	f := newFeeder(t, meta())
	if got := head(t, f); got != `[null,null]` {
		t.Errorf("before any row: %s", got)
	}
	f.feed(turnCtx(`{"model":"m","effort":"low","approval_policy":"never","sandbox_policy":{"type":"read-only"},"collaboration_mode":{"mode":"default"}}`))
	want := `[{"model":"m","effort":"low"},{"mode":"default","approval":"never","sandbox":"read-only"}]`
	if got := head(t, f); got != want {
		t.Errorf("head = %s, want %s", got, want)
	}
	c := f.n.Conversation()
	if got := marshal(t, []any{c.Usage, c.Settings}); got != want {
		t.Errorf("conversation = %s", got)
	}
	// a whole snapshot: what it does not name is gone; a data-carrying enum gives its variant
	f.feed(turnCtx(`{"model":"n","approval_policy":{"granular":{"rules":true}}}`))
	if got, want := head(t, f), `[{"model":"n"},{"approval":"granular"}]`; got != want {
		t.Errorf("head = %s, want %s", got, want)
	}
	f.feed(turnCtx(`7`), turnCtx(`null`))
	if got := head(t, f); got != `[{"model":"n"},{"approval":"granular"}]` || f.n.Stats().Skipped["type:turn_context"] != 2 {
		t.Errorf("non-object payload: %s %v", got, f.n.Stats().Skipped)
	}
	f.feed(turnCtx(`{}`))
	if got := head(t, f); got != `[null,null]` {
		t.Errorf("empty snapshot: %s", got)
	}

	long := strings.Repeat("é", 200) + "x" // 401 bytes
	f.feed(turnCtx(fmt.Sprintf(`{"model":%[1]q,"effort":%[1]q,"approval_policy":%[1]q,"sandbox_policy":{"type":%[1]q},"collaboration_mode":{"mode":%[1]q}}`, "x"+long)))
	_, u, _ := f.n.Header()
	s := f.n.Settings()
	for i, v := range []string{u.Model, u.Effort, s.Mode, s.Approval, s.Sandbox} {
		if len(v) > 256 || len(v) < 250 || !utf8.ValidString(v) {
			t.Errorf("string %d: len %d", i, len(v))
		}
	}
}

// Codex 0.180.0 declares permission_profile only. The rows seen so far also had
// sandbox_policy; without it the sandbox is not shown, and the rest still is.
func TestTurnContextWithoutSandboxPolicy(t *testing.T) {
	f := newFeeder(t, meta(), turnCtx(`{"model":"m","effort":"low","approval_policy":"never","permission_profile":{"type":"managed","file_system":{"type":"restricted","entries":[]},"network":"restricted"},"collaboration_mode":{"mode":"default"}}`))
	if got, want := head(t, f), `[{"model":"m","effort":"low"},{"mode":"default","approval":"never"}]`; got != want {
		t.Errorf("head = %s, want %s", got, want)
	}
	if s := f.n.Stats(); s.BadJSON != 0 || len(s.Skipped) != 0 {
		t.Errorf("stats = %+v", s)
	}
}

func TestContext(t *testing.T) {
	info := func(tok, window string) string {
		return fmt.Sprintf(`{"last_token_usage":{"total_tokens":%s},"model_context_window":%s}`, tok, window)
	}
	cases := []struct{ name, info, want string }{
		{"both", info("250", "1000"), `{"tokens":250,"window":1000,"percent":25}`},
		{"window 0", info("250", "0"), `{"tokens":250}`},
		{"no window", `{"last_token_usage":{"total_tokens":250}}`, `{"tokens":250}`},
		{"no tokens", `{"model_context_window":1000}`, `{"window":1000}`},
		{"infinite", info("1e999", "1000"), `{"window":1000}`},
		{"string", info("250", `"1000"`), `{"tokens":250}`},
		{"negative", info("-1", "1000"), `{"window":1000}`},
		{"nothing usable", info(`"a"`, "-5"), `null`},
		{"null", `null`, `null`},
		{"not an object", `5`, `null`},
	}
	for _, c := range cases {
		f := newFeeder(t, meta(), tokens(1, c.info, "null"))
		_, u, _ := f.n.Header()
		got := "null"
		if u != nil {
			got = marshal(t, u.Context)
		}
		if got != c.want || (c.want == "null" && u != nil) {
			t.Errorf("%s: context = %s, want %s", c.name, got, c.want)
		}
		marshal(t, f.n.Conversation())
	}
}

func TestRateLimits(t *testing.T) {
	const five = `{"used_percent":12.5,"window_minutes":300,"resets_at":1767225600}`
	const week = `{"used_percent":0,"window_minutes":10080}`
	const fiveOut = `{"kind":"5h","percent_used":12.5,"resets_at":1767225600000}`
	const weekOut = `{"kind":"7d","percent_used":0}`
	cases := []struct{ name, limits, want string }{
		{"both", `{"limit_id":"codex","primary":` + five + `,"secondary":` + week + `}`, "[" + fiveOut + "," + weekOut + "]"},
		{"one", `{"primary":null,"secondary":` + week + `}`, "[" + weekOut + "]"},
		{"none", `{"primary":null,"secondary":null}`, "null"},
		{"null", `null`, "null"},
		{"unusable percent", `{"primary":{"used_percent":1e999},"secondary":{"used_percent":"5"}}`, "null"},
		{"negative percent", `{"primary":{"used_percent":-1}}`, "null"},
		{"no window, bad reset", `{"primary":{"used_percent":1,"resets_at":"x"}}`, `[{"kind":"other","percent_used":1}]`},
		{"reset overflows", fmt.Sprintf(`{"primary":{"used_percent":1,"resets_at":%d}}`, int64(math.MaxInt64/1000+1)), `[{"kind":"other","percent_used":1}]`},
	}
	for _, c := range cases {
		f := newFeeder(t, meta(), tokens(1, "null", c.limits))
		_, u, _ := f.n.Header()
		got := "null"
		if u != nil {
			got = marshal(t, u.RateLimits)
		}
		if got != c.want || (c.want == "null" && u != nil) {
			t.Errorf("%s: rate limits = %s, want %s", c.name, got, c.want)
		}
	}
}

func TestRateLimitKinds(t *testing.T) {
	f := newFeeder(t, meta())
	for m := range 50001 {
		line := tokens(1, "null", fmt.Sprintf(`{"primary":{"used_percent":1,"window_minutes":%d}}`, m))
		if _, err := f.n.Feed(f.n.Next(), []byte(line)); err != nil {
			t.Fatal(err)
		}
		if _, u, _ := f.n.Header(); u.RateLimits[0].Kind != quota.KindOf(m) {
			t.Fatalf("%d minutes: %q, want %q", m, u.RateLimits[0].Kind, quota.KindOf(m))
		}
	}
}

// A header already handed out never moves, and a row without a reading keeps the last one.
func TestHandedOutUsageIsImmutable(t *testing.T) {
	info := func(tok int) string {
		return fmt.Sprintf(`{"last_token_usage":{"total_tokens":%d},"model_context_window":1000}`, tok)
	}
	limits := func(p, reset int) string {
		return fmt.Sprintf(`{"primary":{"used_percent":%d,"resets_at":%d},"secondary":{"used_percent":%d,"resets_at":%d}}`, p, reset, p+1, reset+1)
	}
	f := newFeeder(t, meta(), turnCtx(`{"model":"m","approval_policy":"never"}`), tokens(1, info(100), limits(10, 100)))
	_, old, _ := f.n.Header()
	oldSettings := f.n.Settings()
	was := marshal(t, []any{old, oldSettings})

	f.feed(tokens(2, info(500), limits(20, 200)), turnCtx(`{"model":"n","approval_policy":"on-request"}`))
	if got := marshal(t, []any{old, oldSettings}); got != was {
		t.Errorf("old header moved: %s, was %s", got, was)
	}
	now := head(t, f)
	for _, want := range []string{`"percent":50`, `"percent_used":20`, `"percent_used":21`, `"resets_at":200000`, `"resets_at":201000`, `"on-request"`} {
		if !strings.Contains(now, want) {
			t.Errorf("new header lacks %s: %s", want, now)
		}
	}
	for _, l := range []string{tokens(3, "null", "null"), tokens(3, `{}`, `{"primary":null,"secondary":null}`)} {
		f.feed(l)
		if got := head(t, f); got != now {
			t.Errorf("after %s: %s, want %s", l, got, now)
		}
	}
	for _, key := range []string{"cost_usd", `"at"`} {
		if _, u, _ := f.n.Header(); strings.Contains(marshal(t, u), key) {
			t.Errorf("usage has %s", key)
		}
	}
	// the conversation is a copy
	c := f.n.Conversation()
	*c.Usage.Context.Percent, c.Usage.RateLimits[0].PercentUsed, *c.Usage.RateLimits[0].ResetsAt, c.Settings.Approval = 1, 1, 1, "x"
	if got := head(t, f); got != now {
		t.Errorf("writing to the conversation moved the header: %s", got)
	}
}

func TestOutputTokens(t *testing.T) {
	outs := func(f *feeder) (got []int64) {
		for _, turn := range f.turns() {
			got = append(got, turn.OutputTokens)
		}
		return got
	}
	f := newFeeder(t, meta(), tokens(1, counted(7, 7), "null"), start(2, "a")) // no turn yet: baseline only
	steps := []struct {
		line    string
		want    int64
		changed bool
	}{
		{tokens(3, counted(17, 10), "null"), 10, true},
		{tokens(3, counted(17, 10), "null"), 10, false}, // sent again
		{tokens(3, "null", "null"), 10, false},
		{tokens(3, `{"last_token_usage":{"output_tokens":0}}`, "null"), 10, false},
		{tokens(3, counted(17, 10), "null"), 10, false}, // a row without a total keeps the baseline
		{tokens(3, counted(5, 3), "null"), 13, true},    // the total fell: add last
		{tokens(3, counted(9, 1000), "null"), 17, true},
		{tokens(3, counted(math.MaxInt64, 1), "null"), 17, false}, // would overflow the turn
	}
	for i, s := range steps {
		changes := f.feed(s.line)
		changed := slices.ContainsFunc(changes, func(c convmodel.Change) bool { return c.TurnID == "a" && c.ItemID == "" })
		if got := outs(f); !slices.Equal(got, []int64{s.want}) || changed != s.changed {
			t.Errorf("step %d: output %v changes %+v, want %d %v", i, got, changes, s.want, s.changed)
		}
	}
	// output reported without a total stays in its turn
	f = newFeeder(t, meta(), start(1, "a"), tokens(2, counted(100, 100), "null"),
		tokens(3, `{"last_token_usage":{"output_tokens":7}}`, "null"),
		start(4, "b"), tokens(5, counted(110, 3), "null"), tokens(6, counted(112, 2), "null"))
	if got := outs(f); !slices.Equal(got, []int64{107, 5}) {
		t.Errorf("a reading without a total: %v", got)
	}
	// the first reading adds last, and goes to the last turn
	f = newFeeder(t, meta(), start(1, "a"), start(2, "b"), tokens(3, counted(100, 4), "null"))
	if got := outs(f); !slices.Equal(got, []int64{0, 4}) {
		t.Errorf("first reading: %v", got)
	}
	// a token_count is a row of the last turn
	f.setLive(false)
	if got := end(f.turns()[1]); got != "interrupted at=3" {
		t.Errorf("turn b = %s", got)
	}
}

func TestInheritedUsage(t *testing.T) {
	ord := func(n int, line string) string { return fmt.Sprintf(`{"ordinal":%d,`, n) + line[1:] }
	f := newFeeder(t, `{"type":"session_meta","payload":{"history_mode":"paginated","subagent_history_start_ordinal":3}}`,
		ord(1, turnCtx(`{"model":"parent","approval_policy":"never"}`)),
		ord(2, tokens(1, counted(50, 50), `{"primary":{"used_percent":1}}`)),
		ord(3, start(2, "a")),
	)
	if got := head(t, f); got != `[null,null]` {
		t.Errorf("head = %s", got)
	}
	f.feed(ord(4, tokens(3, counted(60, 4), "null")))
	if got := f.turns()[0].OutputTokens; got != 4 { // the parent's total is no baseline
		t.Errorf("output = %d", got)
	}
	if got := f.n.Stats().Skipped; !reflect.DeepEqual(got, map[string]int{"inherited": 2}) {
		t.Errorf("skipped = %v", got)
	}
}
