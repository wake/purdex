package conversation

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type promptsResp struct {
	Prompts []struct {
		ID        string `json:"id"`
		TurnIndex int    `json:"turn_index"`
		ItemIndex int    `json:"item_index"`
		At        int64  `json:"at"`
		Source    string `json:"source"`
		Text      string `json:"text"`
	} `json:"prompts"`
	Cursor string `json:"cursor"`
}

func getPrompts(t *testing.T, e *env, query string) promptsResp {
	t.Helper()
	w := e.get("/api/conversations/claude/" + sid + "/prompts" + query)
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var r promptsResp
	if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func ids(r promptsResp) string {
	var s []string
	for _, p := range r.Prompts {
		s = append(s, p.ID)
	}
	return strings.Join(s, ",")
}

func TestPrompts_NewestFirstOwnOnlyAndTruncated(t *testing.T) {
	e := newEnv(t)
	long := strings.Repeat("字", 250)
	e.transcript(userRow("u0", 0, "q0") + "\n" + assistantRow("a0", 1, obj{"type": "text", "text": "ans"}) + "\n" + userRow("u1", 2, long) + "\n")
	r := getPrompts(t, e, "")
	if ids(r) != "u1,u0" || r.Cursor != "" {
		t.Fatalf("prompts %s cursor %q", ids(r), r.Cursor)
	}
	if n := len([]rune(r.Prompts[0].Text)); n != 200 {
		t.Fatalf("text has %d runes, want 200", n)
	}
	if r.Prompts[1].Source != "user" || r.Prompts[1].Text != "q0" || r.Prompts[1].At == 0 {
		t.Fatalf("%+v", r.Prompts[1])
	}
}

func TestPrompts_Batches(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(5))
	a := getPrompts(t, e, "?limit=2")
	if ids(a) != "u4,u3" || a.Cursor == "" {
		t.Fatalf("first batch %s cursor %q", ids(a), a.Cursor)
	}
	b := getPrompts(t, e, "?limit=2&cursor="+a.Cursor)
	if ids(b) != "u2,u1" || b.Cursor == "" {
		t.Fatalf("second batch %s cursor %q", ids(b), b.Cursor)
	}
	c := getPrompts(t, e, "?limit=2&cursor="+b.Cursor)
	if ids(c) != "u0" || c.Cursor != "" {
		t.Fatalf("last batch %s cursor %q", ids(c), c.Cursor)
	}
	// a batch that ends exactly on the oldest message has no cursor either
	d := getPrompts(t, e, "?limit=5")
	if len(d.Prompts) != 5 || d.Cursor != "" {
		t.Fatalf("exact batch: %d prompts, cursor %q", len(d.Prompts), d.Cursor)
	}
}

func TestPrompts_ErrorCodes(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(1))
	base := "/api/conversations/claude/" + sid + "/prompts"
	for url, c := range map[string][2]any{
		"/api/conversations/codex/" + sid + "/prompts": {404, "provider_unsupported"},
		"/api/conversations/claude/not-a-uuid/prompts": {400, "bad_session_id"},
		base + "?limit=0":        {400, "bad_limit"},
		base + "?limit=201":      {400, "bad_limit"},
		base + "?limit=abc":      {400, "bad_limit"},
		base + "?cursor=garbage": {400, "bad_cursor"},
		base + "?cursor=ab:1:2":  {400, "bad_cursor"},
	} {
		if got := errCode(t, e.get(url), c[0].(int)); got != c[1] {
			t.Errorf("%s: code %q, want %q", url, got, c[1])
		}
	}
}

func TestPrompts_ValidationNeverTouchesTheCache(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(1))
	base := "/api/conversations/claude/" + sid + "/prompts"
	for _, u := range []string{base + "?limit=0", base + "?limit=201", base + "?cursor=garbage", "/api/conversations/claude/x/prompts", "/api/conversations/codex/" + sid + "/prompts"} {
		e.get(u)
	}
	if e.owners.calls != 0 || e.mod.cache.Len() != 0 {
		t.Fatalf("a rejected request reached the resolver (%d lookups) or the cache (%d entries)", e.owners.calls, e.mod.cache.Len())
	}
}

func TestPrompts_NotFound(t *testing.T) {
	e := newEnv(t)
	if got := errCode(t, e.get("/api/conversations/claude/"+sid+"/prompts"), 404); got != "not_found" {
		t.Fatalf("code %q", got)
	}
}

func TestPrompts_ForeignEpochIsStale(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(3))
	a := getPrompts(t, e, "?limit=1")
	cur := "zzzz" + a.Cursor[strings.IndexByte(a.Cursor, ':'):]
	if got := errCode(t, e.get("/api/conversations/claude/"+sid+"/prompts?cursor="+cur), 409); got != "cursor_stale" {
		t.Fatalf("code %q", got)
	}
}

func TestPrompts_RebuildInvalidatesOldCursor(t *testing.T) {
	for name, rewrite := range map[string]func(e *env, p string){
		"same inode": func(e *env, p string) {
			if err := os.WriteFile(p, []byte(idleTurns(1)), 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"replaced file": func(e *env, p string) {
			tmp := p + ".new"
			if err := os.WriteFile(tmp, []byte(idleTurns(1)), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(tmp, p); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			p := e.transcript(idleTurns(4))
			a := getPrompts(t, e, "?limit=2")
			rewrite(e, p)
			w := e.get("/api/conversations/claude/" + sid + "/prompts?limit=2&cursor=" + a.Cursor)
			if got := errCode(t, w, 409); got != "cursor_stale" {
				t.Fatalf("code %q", got)
			}
			if fresh := getPrompts(t, e, ""); ids(fresh) != "u0" {
				t.Fatalf("fresh read after the rebuild: %s", ids(fresh))
			}
		})
	}
}
