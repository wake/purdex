package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/convfeed"
)

// splitTranscript puts the first turns of idleTurns(total) where a moved session leaves them, and the rest where it goes on.
// It writes the old file in place, so no stream may be open on it.
func (e *env) splitTranscript(first, total int) {
	e.t.Helper()
	lines := strings.SplitAfter(idleTurns(total), "\n")
	e.moveSessionWith(e.transcript(strings.Join(lines[:2*first], "")), strings.Join(lines[2*first:], ""))
}

// Every read of a moved conversation sees all of it (#4329): what the endpoints answer is what they answer for one file.
func TestMoved_EndpointsAnswerForTheWholeConversation(t *testing.T) {
	split, whole := searchEnv(t), newEnv(t)
	split.splitTranscript(5, 8)
	whole.transcript(idleTurns(8))
	url := "/api/conversations/claude/" + sid
	for _, q := range []string{"?turns=3", "?turns=3&before=5", "?turns=3&before=2", "?turns=3&around=u1"} {
		a, b := decode(t, split.get(url+q)), decode(t, whole.get(url+q))
		a.Cursor, b.Cursor = "", ""
		aj, _ := json.Marshal(a)
		bj, _ := json.Marshal(b)
		if string(aj) != string(bj) || a.Window.TotalTurns != 8 {
			t.Errorf("%s:\n got %s\nwant %s", q, aj, bj)
		}
	}
	if got := ids(getPrompts(t, split, "")); got != "u7,u6,u5,u4,u3,u2,u1,u0" {
		t.Errorf("prompts %s", got)
	}
	if r := search(t, split, obj{"q": "question 1"}); len(r.Results) != 1 {
		t.Errorf("search: %+v", r)
	}
}

func TestMoved_WhileOpenIsResetThenTheWholeConversation(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(5))
	c := e.connect(e.server(), "?turns=3")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	e.moveSessionWith(p, strings.TrimPrefix(idleTurns(6), idleTurns(5)))
	c.expect("conversation.reset")
	var snap snapshot
	_ = json.Unmarshal(c.expect("conversation.snapshot").Value, &snap)
	if len(snap.Conversation.Turns) != 3 || snap.Window.TotalTurns != 6 || snap.Window.LastIndex != 5 {
		t.Fatalf("%d turns, window %+v", len(snap.Conversation.Turns), snap.Window)
	}
}

// followerOnOldFile is a stream that never looks its file up again by itself and is known to hold the old file: it has sent
// a row appended to it. Every changes frame after that is one more full read by it.
func (e *env) followerOnOldFile(srv *httptest.Server, p string) *wsClient {
	e.t.Helper()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	appendRows(e.t, p, userRow("u4", 8, "question 4"))
	c.expect("conversation.changes")
	return c
}

// moveSession sets the old file aside and lets the session go on elsewhere; it returns the new file.
func (e *env) moveSession(p string) string {
	e.t.Helper()
	return e.moveSessionWith(p, userRow("u9", 10, "after the move")+"\n")
}

// moveSessionWith is moveSession going on with rest. The new file is renamed into place: an open stream must never see it half written.
func (e *env) moveSessionWith(p, rest string) string {
	e.t.Helper()
	if err := os.Rename(p, p+".superseded-1"); err != nil {
		e.t.Fatal(err)
	}
	next := filepath.Join(e.home, ".claude", "projects", "-work-y", sid+".jsonl")
	if err := os.MkdirAll(filepath.Dir(next), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(next+".tmp", []byte(rest), 0o644); err != nil {
		e.t.Fatal(err)
	}
	if err := os.Rename(next+".tmp", next); err != nil {
		e.t.Fatal(err)
	}
	return next
}

func (e *env) lookups() int {
	e.owners.mu.Lock()
	defer e.owners.mu.Unlock()
	return e.owners.calls
}

func epochOf(t *testing.T, cursor string) string {
	t.Helper()
	epoch, _, err := convfeed.ParseCursor(cursor)
	if err != nil {
		t.Fatal(err)
	}
	return epoch
}

// A follower still holding the file from before a move must not feed it back over what another reader has since read (#4420).
func TestMoved_AFollowerDoesNotStartTheEntryOverWithTheOldFile(t *testing.T) {
	for name, followers := range map[string]int{"one follower": 1, "two followers": 2} {
		t.Run(name, func(t *testing.T) {
			e, _ := wsEnv(t)
			e.mod.tweak.reresolve = time.Hour
			p := e.transcript(idleTurns(4))
			srv := e.server()
			cs := []*wsClient{e.followerOnOldFile(srv, p)}
			if followers == 2 {
				c := e.connect(srv, "")
				c.expect("conversation.snapshot")
				c.expect("approvals.snapshot")
				appendRows(t, p, userRow("u4b", 8.5, "one more"))
				cs[0].expect("conversation.changes")
				c.expect("conversation.changes")
				cs = append(cs, c)
			}
			next := e.moveSession(p)

			read := func() snapshot { return decode(t, e.get("/api/conversations/claude/"+sid)) }
			moved := read()
			epoch, total := epochOf(t, moved.Cursor), moved.Window.TotalTurns
			for _, c := range cs { // sent only after a full read by this follower that came after the move
				c.expect("conversation.reset")
				var got snapshot
				if err := json.Unmarshal(c.expect("conversation.snapshot").Value, &got); err != nil {
					t.Fatal(err)
				}
				if got.Window.TotalTurns != total || epochOf(t, got.Cursor) != epoch {
					t.Fatalf("follower: window %+v, cursor %s, want %d turns in epoch %s", got.Window, got.Cursor, total, epoch)
				}
			}
			for i := range 3 { // both kinds of reader go on reading: no further reset, no further epoch
				appendRows(t, next, userRow(fmt.Sprintf("n%d", i), float64(11+i), "more"))
				if got := epochOf(t, read().Cursor); got != epoch {
					t.Fatalf("round %d: epoch %s, want %s", i, got, epoch)
				}
				for _, c := range cs {
					c.expect("conversation.changes")
				}
			}
		})
	}
}

// The same with the readers running beside the follower's polls, not taking turns with them (#4420).
func TestMoved_AFollowerAndParallelReadsShareOneEpoch(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve = time.Hour
	p := e.transcript(idleTurns(4))
	c := e.followerOnOldFile(e.server(), p)
	next := e.moveSession(p)

	const readers = 2
	var (
		wg, first sync.WaitGroup
		epochs    [readers]map[string]int // reads per epoch, a failed read under its error
	)
	start, stop := make(chan struct{}), make(chan struct{})
	read := func() string { // no t.Fatal: it runs off the test goroutine
		w := e.get("/api/conversations/claude/" + sid)
		var s snapshot
		if err := json.Unmarshal(w.Body.Bytes(), &s); w.Code != 200 || err != nil {
			return fmt.Sprintf("status %d, %v: %s", w.Code, err, w.Body.String())
		}
		epoch, _, err := convfeed.ParseCursor(s.Cursor)
		if err != nil {
			return err.Error()
		}
		return epoch
	}
	first.Add(readers)
	for i := range readers {
		epochs[i] = map[string]int{}
		wg.Go(func() {
			<-start
			epochs[i][read()]++
			first.Done()
			for {
				select {
				case <-stop:
					return
				default:
					epochs[i][read()]++
				}
			}
		})
	}
	finish := sync.OnceFunc(func() { close(stop); wg.Wait() })
	defer finish() // a failure below must not leave the readers running
	close(start)
	first.Wait()

	c.expect("conversation.reset")
	var snap snapshot
	if err := json.Unmarshal(c.expect("conversation.snapshot").Value, &snap); err != nil {
		t.Fatal(err)
	}
	epoch := epochOf(t, snap.Cursor)
	// A frame with the new row follows a full read by the follower (a skipped poll pushes nothing), made while the readers run.
	for i := range 20 {
		text := fmt.Sprintf("parallel %d.", i)
		appendRows(t, next, userRow(fmt.Sprintf("n%d", i), float64(11+i), text))
		for {
			f := c.read()
			if f.Type == "conversation.reset" {
				t.Fatalf("round %d: the follower was reset again", i)
			}
			if f.Type == "conversation.changes" && strings.Contains(string(f.Value), text) {
				break
			}
		}
	}
	finish()
	for i, got := range epochs {
		if len(got) != 1 || got[epoch] == 0 {
			t.Errorf("reader %d: reads per epoch %v, want all in %s", i, got, epoch)
		}
	}
}

type fakeIndex string // the one path the conversation index knows

func (p fakeIndex) TranscriptPath(context.Context, string) (string, bool, error) {
	return string(p), true, nil
}

func (e *env) failOwners(err error) {
	e.owners.mu.Lock()
	defer e.owners.mu.Unlock()
	e.owners.err = err
}

// snapshotAfterReset returns the turn count of the snapshot a follower is started over with; what comes before the reset
// (the capabilities follow whether the source is live) is passed over.
func (c *wsClient) snapshotAfterReset() int {
	c.t.Helper()
	for c.read().Type != "conversation.reset" {
	}
	var s snapshot
	if err := json.Unmarshal(c.expect("conversation.snapshot").Value, &s); err != nil {
		c.t.Fatal(err)
	}
	return s.Window.TotalTurns
}

// A file found while the owner could not be asked may be an older one of the same name: the follower looks again soon,
// with nothing written and nothing read over HTTP to prompt it (#4420).
func TestMoved_AFileFoundWithoutTheOwnerIsLookedUpAgain(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve, e.mod.tweak.full = time.Hour, time.Hour
	light := &stillLight{} // with it the quiet gate is in play
	light.set("idle")
	e.mod.light = light
	a := e.transcript(idleTurns(4))
	b := filepath.Join(e.home, ".claude", "projects", "-work-y", sid+".jsonl")
	if err := os.MkdirAll(filepath.Dir(b), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(b, []byte(userRow("u9", 10, "the owner's file")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	e.mod.resolver.Index = fakeIndex(a)
	e.owners.own = []convfeed.Owner{{TranscriptPath: b, Status: "idle", SeenAt: 1, FrameID: "f1"}}

	c := e.connect(e.server(), "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	appendRows(t, b, userRow("u10", 11, "held"))
	c.expect("conversation.changes")

	e.failOwners(errors.New("no answer"))
	if got := decode(t, e.get("/api/conversations/claude/"+sid)).Window.TotalTurns; got != 4 {
		t.Fatalf("the read without the owner: %d turns, want the index's 4", got)
	}
	appendRows(t, b, userRow("u11", 12, "a full read")) // the follower's next one finds the entry elsewhere
	if got := c.snapshotAfterReset(); got != 4 {
		t.Fatalf("follower: %d turns, want the index's 4", got)
	}
	e.failOwners(nil)
	if got := c.snapshotAfterReset(); got != 7 { // the owner's 3 turns behind the 4 of the file it went on from
		t.Fatalf("follower: %d turns, want 7", got)
	}
}

// While the owner stays unanswerable the follower does not look the file up on every full read.
func TestMoved_AnUnaskableOwnerIsNotAskedOnEveryRead(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve = time.Hour
	e.failOwners(errors.New("no answer"))
	p := e.transcript(idleTurns(4))
	c := e.followerOnOldFile(e.server(), p)
	before, start := e.lookups(), time.Now()
	for i := range 20 {
		appendRows(t, p, userRow(fmt.Sprintf("n%d", i), float64(9+i), "more"))
		c.expect("conversation.changes")
	}
	got := e.lookups() - before
	if most := int(time.Since(start)/defaultLookupRetry) + 1; got > most {
		t.Fatalf("%d lookups during 20 full reads, want at most %d", got, most)
	}
}

// Each lookup in a row with no reliable answer doubles the wait up to reresolveEvery; one good answer starts it over.
// A lookup that failed and one that could not ask the owner share the wait.
func TestMoved_TheWaitForAReliableLookupDoubles(t *testing.T) {
	const s = time.Second
	for name, tc := range map[string]struct {
		every   time.Duration
		lookups []string
		want    []time.Duration
	}{
		"doubles up to the cap":             {10 * s, []string{"unknown", "unknown", "unknown", "unknown", "unknown", "unknown"}, []time.Duration{s, 2 * s, 4 * s, 8 * s, 10 * s, 10 * s}},
		"an answer starts over":             {10 * s, []string{"unknown", "unknown", "idle", "unknown", "unknown"}, []time.Duration{s, 2 * s, 0, s, 2 * s}},
		"never past a short reresolveEvery": {s / 2, []string{"unknown", "error"}, []time.Duration{s / 2, s / 2}},
		"errors and unknown share one wait": {10 * s, []string{"error", "unknown", "error", "idle", "error"}, []time.Duration{s, 2 * s, 4 * s, 0, s}},
	} {
		var wait time.Duration
		for i, got := range tc.lookups {
			status, err := got, error(nil)
			if got == "error" {
				status, err = "", convfeed.ErrNotFound
			}
			if wait = lookupWait(wait, status, err, tc.every); wait != tc.want[i] {
				t.Errorf("%s: lookup %d (%s): wait %v, want %v", name, i, got, wait, tc.want[i])
			}
		}
	}
}

// Without a move a follower compares identities and nothing else: it looks no file up.
func TestMoved_AFollowerOfAnUnmovedFileLooksNothingUp(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve = time.Hour
	p := e.transcript(idleTurns(4))
	c := e.followerOnOldFile(e.server(), p)
	before := e.lookups()
	for i := range 5 {
		appendRows(t, p, userRow(fmt.Sprintf("n%d", i), float64(9+i), "more"))
		c.expect("conversation.changes")
	}
	if got := e.lookups(); got != before {
		t.Fatalf("%d lookups during 5 full reads of an unmoved file", got-before)
	}
}

// The entry taken to another file for a moment costs one lookup: the read that follows it brings the entry back.
func TestMoved_AnEntryTakenElsewhereCostsOneLookup(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve = time.Hour
	p := e.transcript(idleTurns(4))
	c := e.followerOnOldFile(e.server(), p)

	ctx := context.Background()
	pr, _ := e.mod.provider("claude")
	entry, release, err := pr.cache.Acquire(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	var before int
	if err := entry.Exclusive(ctx, func() error {
		src, err := pr.resolve(ctx, sid)
		if err != nil {
			return err
		}
		defer src.Closer.Close()
		src.Identity = "another file"
		before = e.lookups()
		_, err = entry.Refresh(ctx, src)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	c.expect("conversation.reset")
	c.expect("conversation.snapshot")
	for i := range 5 {
		appendRows(t, p, userRow(fmt.Sprintf("n%d", i), float64(9+i), "more"))
		c.expect("conversation.changes")
	}
	if got := e.lookups() - before; got != 1 {
		t.Fatalf("%d lookups, want 1", got)
	}
}

// The dialogue file goes on from the turn it had reached before the move.
func TestMoved_TurnsFromFindsATurnOfBefore(t *testing.T) {
	e := newEnv(t)
	e.transcript(idleTurns(5))
	ctx := context.Background()
	before, err := e.mod.TurnsFrom(ctx, "claude", sid, "u3")
	if err != nil || !before.Found || len(before.Turns) != 2 {
		t.Fatalf("%+v, %v", before, err)
	}
	e.splitTranscript(5, 7)
	after, err := e.mod.TurnsFrom(ctx, "claude", sid, "u3")
	if err != nil || !after.Found || len(after.Turns) != 4 || after.Turns[0].Index != 3 {
		t.Fatalf("%+v, %v", after, err)
	}
	a, _ := json.Marshal(before.Turns[0])
	b, _ := json.Marshal(after.Turns[0])
	if string(a) != string(b) {
		t.Fatalf("the turn changed:\nbefore %s\nafter  %s", a, b)
	}
}

// A request that goes away during the lookup leaves nothing half read for the next one.
func TestMoved_AfterACancelledRequestTheNextSeesAll(t *testing.T) {
	e := newEnv(t)
	e.splitTranscript(5, 8)
	ctx, cancel := context.WithCancel(context.Background())
	e.owners.onCall = cancel
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/conversations/claude/"+sid, nil).WithContext(ctx))
	e.owners.onCall = nil
	if s := decode(t, e.get("/api/conversations/claude/"+sid)); s.Window.TotalTurns != 8 {
		t.Fatalf("window %+v", s.Window)
	}
}

// The daemon's stop ends the read of several files: it does not wait for the request.
func TestMoved_StopEndsTheRead(t *testing.T) {
	e := newEnv(t)
	e.splitTranscript(5, 8)
	e.mod.resolver.Lifetime = e.mod.lifetime // as Init wires it
	ctx := context.Background()
	if err := e.mod.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := e.mod.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if w := e.get("/api/conversations/claude/" + sid); w.Code == 200 {
		t.Fatalf("a stopped module read the whole conversation: %d", w.Code)
	}
	if err := e.mod.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer e.mod.Stop(ctx)
	if s := decode(t, e.get("/api/conversations/claude/"+sid)); s.Window.TotalTurns != 8 {
		t.Fatalf("window %+v", s.Window)
	}
}
