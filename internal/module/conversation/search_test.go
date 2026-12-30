package conversation

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/wake/purdex/internal/convmodel"
)

func TestSearch_SharedMatchTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/search-match-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Q, Text      string
		Valid, Match bool
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("%d cases, err %v", len(cases), err)
	}
	for _, c := range cases {
		q, code := validQuery(c.Q)
		if (code == "") != c.Valid {
			t.Errorf("validQuery(%q) code %q, want valid=%v", c.Q, code, c.Valid)
			continue
		}
		if c.Valid && matcher(q).MatchString(c.Text) != c.Match {
			t.Errorf("%q in %q: match %v, want %v", c.Q, c.Text, !c.Match, c.Match)
		}
	}
}

func TestSearch_QueryLength(t *testing.T) {
	for q, want := range map[string]string{
		strings.Repeat("字", 256):             "",
		" " + strings.Repeat("a", 256) + " ": "",
		strings.Repeat("字", 257):             "query_too_long",
		strings.Repeat("a", 257):             "query_too_long",
		"a":                                  "query_too_short",
		"\u0085a":                            "",                // JS trim() keeps U+0085 …
		"\uFEFFa":                            "query_too_short", // … and cuts U+FEFF
	} {
		if _, code := validQuery(q); code != want {
			t.Errorf("%d runes: code %q, want %q", utf8.RuneCountInString(q), code, want)
		}
	}
}

func TestSearch_Snippet(t *testing.T) {
	pad := func(n int) string { return strings.Repeat("字", n) }
	for name, c := range map[string]struct{ text, q, want string }{
		"start":      {"hit" + pad(150), "hit", "hit" + pad(100) + "…"},
		"middle":     {pad(60) + "hit" + pad(150), "hit", "…" + pad(40) + "hit" + pad(100) + "…"},
		"end":        {pad(60) + "hit", "hit", "…" + pad(40) + "hit"},
		"whole":      {pad(40) + "hit" + pad(100), "hit", pad(40) + "hit" + pad(100)},
		"whitespace": {"one\n\n  two\thit\r\nthree", "hit", "one two hit three"},
		"first hit":  {"aa hit bb HIT", "hit", "aa hit bb HIT"},
		"long hit":   {pad(50) + "X" + pad(200) + "尾", "X" + pad(200), "…" + pad(40) + "X" + pad(200) + "尾"},
		"emoji":      {strings.Repeat("😀", 50) + "hit" + strings.Repeat("é", 120), "hit", "…" + strings.Repeat("😀", 40) + "hit" + strings.Repeat("é", 100) + "…"},
	} {
		loc := matcher(c.q).FindStringIndex(c.text)
		if loc == nil {
			t.Fatalf("%s: no match", name)
		}
		got := snippet(c.text, loc[0], loc[1])
		if got != c.want || !utf8.ValidString(got) {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}

const searchPath = "/api/conversations/claude/" + sid + "/search"

// searchEnv is newEnv with the search fields New sets.
func searchEnv(t *testing.T) *env {
	t.Helper()
	e := newEnv(t)
	d := New()
	e.mod.searchSem, e.mod.now = d.searchSem, d.now
	return e
}

type searchResp struct {
	Results []struct {
		ItemID    string          `json:"item_id"`
		TurnIndex int             `json:"turn_index"`
		ItemIndex int             `json:"item_index"`
		At        int64           `json:"at"`
		Kind      string          `json:"kind"`
		Source    string          `json:"source"`
		From      *convmodel.From `json:"from"`
		Snippet   string          `json:"snippet"`
	} `json:"results"`
	Cursor string `json:"cursor"`
}

func search(t *testing.T, e *env, body obj) searchResp {
	t.Helper()
	b, _ := json.Marshal(body)
	w := e.post(searchPath, string(b))
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"results":[`) {
		t.Fatalf("results is not an array: %s", w.Body.String())
	}
	var r searchResp
	if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func found(r searchResp) string {
	var s []string
	for _, x := range r.Results {
		s = append(s, x.ItemID)
	}
	return strings.Join(s, ",")
}

func TestSearch_NewestFirstBothSidesOneResultPerMessage(t *testing.T) {
	e := searchEnv(t)
	e.transcript(userRow("u0", 0, "needle and needle again") + "\n" +
		assistantRow("a0", 1, obj{"type": "text", "text": "a NEEDLE, another needle"}) + "\n" +
		originRow("p0", 2, "peer", "peer needle") + "\n" +
		assistantRow("a1", 3, obj{"type": "text", "text": "nothing here"}) + "\n")
	r := search(t, e, obj{"q": " needle "})
	if len(r.Results) != 3 || r.Cursor != "" {
		t.Fatalf("results %s cursor %q", found(r), r.Cursor)
	}
	peer, agent, user := r.Results[0], r.Results[1], r.Results[2]
	if peer.Kind != "user" || peer.Source != "peer" || peer.From == nil || peer.From.Name != "kenji" || peer.Snippet != "peer needle" {
		t.Fatalf("peer %+v", peer)
	}
	if agent.Kind != "agent" || agent.Source != "" || agent.From != nil || agent.At == 0 || agent.ItemIndex != 1 {
		t.Fatalf("agent %+v", agent)
	}
	if user.Kind != "user" || user.Source != "user" || user.From != nil || user.ItemID != "u0" || user.TurnIndex > agent.TurnIndex {
		t.Fatalf("user %+v", user)
	}
}

func TestSearch_Batches(t *testing.T) {
	e := searchEnv(t)
	e.transcript(idleTurns(5))
	var got []string
	body := obj{"q": "question", "limit": 2}
	for i := 0; ; i++ {
		r := search(t, e, body)
		got = append(got, found(r))
		if r.Cursor == "" {
			break
		}
		if i > 5 {
			t.Fatal("no last batch")
		}
		body["cursor"] = r.Cursor
	}
	if s := strings.Join(got, "|"); s != "u4,u3|u2,u1|u0" {
		t.Fatalf("batches %s", s)
	}
}

// stepClock moves step forward on every read.
func stepClock(step time.Duration) func() time.Time {
	now := time.Unix(0, 0)
	return func() time.Time { now = now.Add(step); return now }
}

func TestSearch_BatchStopsAtTheTimeBudget(t *testing.T) {
	e := searchEnv(t)
	e.transcript(idleTurns(4))                       // newest first: a3 u3 a2 u2 …
	e.mod.now = stepClock(searchBatchBudget * 2 / 5) // the budget runs out on the third message
	a := search(t, e, obj{"q": "question 3"})
	if found(a) != "u3" || a.Cursor == "" {
		t.Fatalf("first batch %s cursor %q", found(a), a.Cursor)
	}
	// nothing matches in the first three: an empty list and a cursor to go on with
	b := search(t, e, obj{"q": "question 0"})
	if len(b.Results) != 0 || b.Cursor == "" {
		t.Fatalf("empty batch %s cursor %q", found(b), b.Cursor)
	}
	if a.Cursor != b.Cursor {
		t.Fatalf("both stopped at the third message: %q %q", a.Cursor, b.Cursor)
	}
	var rest searchResp
	for i, cur := 0, b.Cursor; cur != ""; i, cur = i+1, rest.Cursor {
		if i > 8 {
			t.Fatal("no progress")
		}
		if rest = search(t, e, obj{"q": "question 0", "cursor": cur}); len(rest.Results) > 0 {
			break
		}
	}
	if found(rest) != "u0" || rest.Cursor != "" {
		t.Fatalf("last batch %s cursor %q", found(rest), rest.Cursor)
	}
}

func TestSearch_ErrorCodesNeverEchoTheQuery(t *testing.T) {
	const secret = "zq9-secret-term"
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	e := searchEnv(t)
	e.transcript(idleTurns(3))
	a := search(t, e, obj{"q": "question", "limit": 1})
	if a.Cursor == "" {
		t.Fatal("no cursor to make stale")
	}
	foreign := "zzzz" + a.Cursor[strings.IndexByte(a.Cursor, ':'):]
	enc := func(o obj) string { b, _ := json.Marshal(o); return string(b) }
	for name, c := range map[string]struct {
		path, body string
		status     int
		code, leak string
	}{
		"provider":     {"/api/conversations/gemini/" + sid + "/search", enc(obj{"q": secret}), 404, "provider_unsupported", secret},
		"session id":   {"/api/conversations/claude/nope/search", enc(obj{"q": secret}), 400, "bad_session_id", secret},
		"truncated":    {searchPath, `{"q":"` + secret, 400, "bad_json", secret},
		"two values":   {searchPath, enc(obj{"q": secret}) + "{}", 400, "bad_json", secret},
		"wrong type":   {searchPath, `{"q":["` + secret + `"]}`, 400, "bad_json", secret},
		"too large":    {searchPath, enc(obj{"q": strings.Repeat(secret, 3000)}), 413, "too_large", secret},
		"short":        {searchPath, enc(obj{"q": " Ω "}), 400, "query_too_short", "Ω"},
		"long":         {searchPath, enc(obj{"q": secret + strings.Repeat("a", 256)}), 400, "query_too_long", secret},
		"limit 0":      {searchPath, enc(obj{"q": secret, "limit": 0}), 400, "bad_limit", secret},
		"limit 101":    {searchPath, enc(obj{"q": secret, "limit": 101}), 400, "bad_limit", secret},
		"cursor":       {searchPath, enc(obj{"q": secret, "cursor": "garbage"}), 400, "bad_cursor", secret},
		"empty cursor": {searchPath, enc(obj{"q": secret, "cursor": ""}), 400, "bad_cursor", secret},
		"cursor range": {searchPath, enc(obj{"q": secret, "cursor": "ab:18446744073709551615"}), 400, "bad_cursor", secret},
		"stale":        {searchPath, enc(obj{"q": secret, "cursor": foreign}), 409, "cursor_stale", secret},
		"not found":    {"/api/conversations/claude/00000000-0000-4000-8000-000000000000/search", enc(obj{"q": secret}), 404, "not_found", secret},
	} {
		w := e.post(c.path, c.body)
		if got := errCode(t, w, c.status); got != c.code {
			t.Errorf("%s: code %q, want %q", name, got, c.code)
		}
		if strings.Contains(w.Body.String(), c.leak) {
			t.Errorf("%s: the query is in the answer", name)
		}
	}
	search(t, e, obj{"q": secret}) // and a search that succeeds logs nothing of it either
	if strings.Contains(logs.String(), secret) || strings.Contains(logs.String(), "Ω") {
		t.Errorf("the query is in the log: %s", logs.String())
	}
}

func TestSearch_ValidationNeverTouchesTheCache(t *testing.T) {
	e := searchEnv(t)
	e.transcript(idleTurns(1))
	for _, body := range []string{"x", `{}`, `{"q":"a"}`, `{"q":"ab","limit":0}`, `{"q":"ab","cursor":"x"}`} {
		e.post(searchPath, body)
	}
	if e.owners.calls != 0 || e.mod.cache.Len() != 0 {
		t.Fatalf("a rejected request reached the resolver (%d lookups) or the cache (%d entries)", e.owners.calls, e.mod.cache.Len())
	}
}

func TestSearch_RebuildInvalidatesOldCursor(t *testing.T) {
	for name, rewrite := range map[string]func(t *testing.T, p string){
		"same inode": func(t *testing.T, p string) {
			if err := os.WriteFile(p, []byte(idleTurns(1)), 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"replaced file": func(t *testing.T, p string) {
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
			e := searchEnv(t)
			p := e.transcript(idleTurns(4))
			a := search(t, e, obj{"q": "question", "limit": 2})
			rewrite(t, p)
			b, _ := json.Marshal(obj{"q": "question", "cursor": a.Cursor})
			if got := errCode(t, e.post(searchPath, string(b)), 409); got != "cursor_stale" {
				t.Fatalf("code %q", got)
			}
			if fresh := found(search(t, e, obj{"q": "question"})); fresh != "u0" {
				t.Fatalf("fresh search after the rebuild: %s", fresh)
			}
		})
	}
}

func TestSearch_BusyWhenBothSlotsAreTaken(t *testing.T) {
	e := searchEnv(t)
	e.transcript(idleTurns(1))
	if cap(e.mod.searchSem) != 2 {
		t.Fatalf("%d slots, want 2", cap(e.mod.searchSem))
	}
	e.mod.searchSem <- struct{}{}
	e.mod.searchSem <- struct{}{}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- e.post(searchPath, `{"q":"question"}`) }()
	select {
	case w := <-done:
		if got := errCode(t, w, 503); got != "busy" {
			t.Fatalf("code %q", got)
		}
	case <-time.After(time.Second):
		t.Fatal("the third search waited for a slot")
	}
	<-e.mod.searchSem
	<-e.mod.searchSem
	for range 3 { // a finished search gives its slot back
		search(t, e, obj{"q": "question"})
	}
	if n := len(e.mod.searchSem); n != 0 {
		t.Fatalf("%d slots still held", n)
	}
}

func TestSearch_CancelledRequestWritesNothing(t *testing.T) {
	for name, early := range map[string]bool{"before": true, "during the scan": false} {
		t.Run(name, func(t *testing.T) {
			e := searchEnv(t)
			e.transcript(idleTurns(4))
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			reads := 0 // one read sets the deadline, then one per message scanned
			e.mod.now = func() time.Time {
				reads++
				cancel()
				return time.Unix(0, 0)
			}
			if early {
				cancel()
			}
			w := httptest.NewRecorder()
			w.Code = 0
			e.mux.ServeHTTP(w, httptest.NewRequestWithContext(ctx, http.MethodPost, searchPath, io.NopCloser(strings.NewReader(`{"q":"question"}`))))
			if w.Body.Len() != 0 || w.Code != 0 || reads > 1 {
				t.Fatalf("status %d body %q clock reads %d", w.Code, w.Body.String(), reads)
			}
		})
	}
	// The last reads of a batch: nothing is written for a client that left by then.
	for name, c := range map[string]struct {
		cursorAtOldest bool
		cancelOn       int // the clock read that cancels and ends the batch: 1 sets the deadline, 2 follows the first message
	}{"nothing older than the cursor": {true, 1}, "after the last message of the batch": {false, 2}} {
		t.Run(name, func(t *testing.T) {
			e := searchEnv(t)
			e.transcript(idleTurns(4))
			body := obj{"q": "answer"}
			if c.cursorAtOldest {
				first := search(t, e, obj{"q": "question", "limit": 1})
				body["cursor"] = first.Cursor[:strings.IndexByte(first.Cursor, ':')] + ":0"
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			reads := 0
			e.mod.now = func() time.Time {
				if reads++; reads < c.cancelOn {
					return time.Unix(0, 0)
				}
				cancel()
				return time.Unix(int64(reads), 0) // far past the deadline after the first read
			}
			b, _ := json.Marshal(body)
			w := httptest.NewRecorder()
			w.Code = 0
			e.mux.ServeHTTP(w, httptest.NewRequestWithContext(ctx, http.MethodPost, searchPath, bytes.NewReader(b)))
			if w.Body.Len() != 0 || w.Code != 0 || reads != c.cancelOn {
				t.Fatalf("status %d body %q clock reads %d", w.Code, w.Body.String(), reads)
			}
		})
	}
}

// BenchmarkSearchScan scans 20 MB of mixed Chinese and English for a word that is nowhere (spec §6: below 20 MB/s the
// batch budget goes up to 400 ms).
func BenchmarkSearchScan(b *testing.B) {
	msg := strings.Repeat("先把 tmux 視窗的大小固定下來, then re-read the transcript 再比對。\n", 64)
	msgs := make([]string, 20<<20/len(msg))
	for i := range msgs {
		msgs[i] = msg
	}
	for name, q := range map[string]string{"latin": "zyzzyva", "cjk": "饕餮"} {
		b.Run(name, func(b *testing.B) {
			re := matcher(q)
			b.SetBytes(int64(len(msg) * len(msgs)))
			for b.Loop() {
				for _, s := range msgs {
					if re.FindStringIndex(s) != nil {
						b.Fatal("found")
					}
				}
			}
		})
	}
}

// A body whose JSON value fits but whose tail passes the limit is too large, not malformed.
func TestSearch_OversizedTailIsTooLarge(t *testing.T) {
	e := searchEnv(t)
	w := e.post(searchPath, `{"q":"ab"}`+strings.Repeat(" ", maxSubmitBody))
	errOf(t, w, http.StatusRequestEntityTooLarge, "too_large")
}

func TestSearch_BodyMustBeOneObject(t *testing.T) {
	e := searchEnv(t)
	for _, body := range []string{`null`, `[]`, `"x"`, `1`} {
		w := e.post(searchPath, body)
		if got := errCode(t, w, http.StatusBadRequest); got != "bad_json" {
			t.Errorf("%s: code %q, want bad_json", body, got)
		}
	}
}

func TestSearch_CursorBetweenTwoMessagesGoesOnWithTheOlderOne(t *testing.T) {
	e := searchEnv(t)
	e.transcript(idleTurns(4))
	first := search(t, e, obj{"q": "answer", "limit": 1})
	epoch := first.Cursor[:strings.IndexByte(first.Cursor, ':')]
	// no message sits at (turn 1, position 5): it falls between a1 and u2
	if got := found(search(t, e, obj{"q": "answer", "cursor": encodePage(epoch, 1, 5)})); got != "a1,a0" {
		t.Fatalf("results %s, want a1,a0", got)
	}
}

// One search is one pass from new to old (spec §5.3): a message revised after the cursor passed it does not come back in
// that pass, and the cursor stays good.
func TestSearch_MessageRevisedBehindTheCursorWaitsForANewSearch(t *testing.T) {
	e := searchEnv(t)
	p := e.transcript(userRow("u0", 0, "first") + "\n" + userRow("b", 1, "needle b") + "\n" +
		assistantRow("a", 2, obj{"type": "text", "text": "draft"}) + "\n")
	first := search(t, e, obj{"q": "needle", "limit": 1})
	if found(first) != "b" || first.Cursor == "" {
		t.Fatalf("before the revision: %s cursor %q", found(first), first.Cursor)
	}
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(assistantRow("a", 2, obj{"type": "text", "text": "needle a"}) + "\n"); err != nil {
		t.Fatal(err)
	}
	if rest := search(t, e, obj{"q": "needle", "limit": 1, "cursor": first.Cursor}); found(rest) != "" || rest.Cursor != "" {
		t.Fatalf("the rest of the pass: %s cursor %q", found(rest), rest.Cursor)
	}
	if fresh := found(search(t, e, obj{"q": "needle"})); fresh != "a,b" {
		t.Fatalf("a new search: %s", fresh)
	}
}
