package ccnorm

import (
	"encoding/json"
	"fmt"
	"testing"
)

// uid is a uuid of the shape Claude Code writes.
func uid(n int) string { return fmt.Sprintf("%08x-1111-4222-8333-444444444444", n) }

// feedSegments feeds each segment's rows, calling Segment before each.
func feedSegments(t *testing.T, segs ...[][]byte) *Normalizer {
	t.Helper()
	n := New(Options{SessionID: "7e7f214b-c4e3-48cd-ab15-62a3471bd4fd"})
	for i, rows := range segs {
		n.Segment(i < len(segs)-1)
		for _, r := range rows {
			if _, err := n.Feed(n.Next(), r); err != nil {
				t.Fatal(err)
			}
		}
	}
	return n
}

func modelJSON(t *testing.T, n *Normalizer) string {
	t.Helper()
	b, err := json.Marshal(n.Conversation())
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Rows copied from an earlier file change nothing: the model is the one the rows give when each is there once.
func TestSegment_CopiedRowsChangeNothing(t *testing.T) {
	old := [][]byte{
		userRow(uid(1), 1, "go"), assistantRow(uid(2), 2, "m", toolUseBlock("toolu_1", "Bash", obj{"command": "ls"})),
		turnDuration(uid(3), 3, 1500), userRow(uid(4), 4, "more"), assistantRow(uid(5), 5, "m", toolUseBlock("toolu_2", "Bash", obj{"command": "pwd"})),
	}
	// the next file: copies (one changed on the way), then the result of the old file's tool, then new rows
	next := [][]byte{toolResultRow(uid(6), 6, "toolu_2", "/w"), assistantText(uid(7), 7, "done"), userRow(uid(8), 8, "third")}
	copies := [][]byte{old[0], old[1], old[2], userRow(uid(4), 9, "more, rewritten"), old[4]}

	n := feedSegments(t, old, append(append([][]byte{}, copies...), next...))
	want := norm(t, append(append([][]byte{}, old...), next...)...)
	if got, want := modelJSON(t, n), modelJSON(t, want); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if n.Stats().Skipped["replayed_uuid"] != len(copies) {
		t.Errorf("skipped = %v", n.Stats().Skipped)
	}
	// a third file with copies of both
	n = feedSegments(t, old, next[:2], [][]byte{old[0], next[1], next[2]})
	if got, want := modelJSON(t, n), modelJSON(t, want); got != want {
		t.Errorf("three segments: got  %s\nwant %s", got, want)
	}
}

// Twice in one file is what it was before; only a copy of an earlier file's row is left out.
func TestSegment_TwiceInOneSegmentIsNotACopy(t *testing.T) {
	rows := [][]byte{userRow(uid(1), 1, "a"), assistantText(uid(2), 2, "b"), assistantText(uid(2), 2, "b")}
	want := modelJSON(t, norm(t, rows...))
	for name, n := range map[string]*Normalizer{
		"in the first":  feedSegments(t, rows, nil),
		"in the last":   feedSegments(t, nil, rows),
		"in the middle": feedSegments(t, nil, rows, nil),
	} {
		if got := modelJSON(t, n); got != want || n.Stats().Skipped["replayed_uuid"] != 0 {
			t.Errorf("%s: skipped %v\ngot  %s\nwant %s", name, n.Stats().Skipped, got, want)
		}
	}
}

// A new file can open with the boundary, copies of old rows, and only then the summary.
func TestSegment_CopiesDoNotEndTheWaitForASummary(t *testing.T) {
	old := [][]byte{userRow(uid(1), 1, "go"), assistantText(uid(2), 2, "ok")}
	n := feedSegments(t, old, [][]byte{compactBoundary(uid(3), 3, "auto"), old[0], old[1], compactSummary(uid(4), 3.1, "what happened")})
	if d := compactedDetail(t, validated(t, n)); d["summary"] != "what happened" {
		t.Fatalf("detail = %v, skipped %v", d, n.Stats().Skipped)
	}
}

func TestSegment_ASidechainRowDoesNotTakeAnID(t *testing.T) {
	n := feedSegments(t, [][]byte{userRow(uid(1), 1, "go"), assistantText(uid(2), 2, "aside", with("isSidechain", true))}, [][]byte{assistantText(uid(2), 3, "main")})
	if got, want := modelJSON(t, n), modelJSON(t, norm(t, userRow(uid(1), 1, "go"), assistantText(uid(2), 3, "main"))); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// Rows that are not messages are never copies, and the queue goes on over the files.
func TestSegment_OtherRowsAndTheQueue(t *testing.T) {
	op := func(o obj) []byte {
		o["type"], o["uuid"], o["timestamp"] = "queue-operation", uid(9), "2026-10-07T12:00:05.000Z"
		return line(o)
	}
	enqueue := op(obj{"operation": "enqueue", "content": "one"})
	n := feedSegments(t, [][]byte{userRow(uid(1), 1, "go"), enqueue}, [][]byte{enqueue, aiTitle("late")})
	want := norm(t, userRow(uid(1), 1, "go"), enqueue, enqueue, aiTitle("late"))
	title, _, q := n.Header()
	wTitle, _, wq := want.Header()
	if title != wTitle || len(q) != len(wq) || len(q) == 0 || n.Stats().Skipped["replayed_uuid"] != 0 {
		t.Fatalf("title %q (want %q), queue %v (want %v), skipped %v", title, wTitle, q, wq, n.Stats().Skipped)
	}
}

// One file: nothing is remembered.
func TestSegment_NotCalledKeepsNoIDs(t *testing.T) {
	if n := norm(t, userRow(uid(1), 1, "a"), assistantText(uid(2), 2, "b")); n.seen != nil {
		t.Fatalf("%d uuids kept", len(n.seen))
	}
	// and the last segment adds none
	if n := feedSegments(t, [][]byte{userRow(uid(1), 1, "a")}, [][]byte{assistantText(uid(2), 2, "b")}); len(n.seen) != 1 {
		t.Fatalf("%d uuids kept, want the first segment's one", len(n.seen))
	}
}

func TestUUIDKey(t *testing.T) {
	a, ok := uuidKey("0E7F214b-c4e3-48cd-ab15-62a3471bd4fd")
	b, ok2 := uuidKey("0e7f214b-c4e3-48cd-ab15-62a3471bd4fd")
	if !ok || !ok2 || a != b || a == [16]byte{} {
		t.Fatal(a, ok, b, ok2)
	}
	for _, s := range []string{"", "u1", "0e7f214b-c4e3-48cd-ab15-62a3471bd4fg", "0e7f214bc4e348cdab1562a3471bd4fd0000", "0e7f214b-c4e3-48cd-ab15-62a3471bd4fd0"} {
		if _, ok := uuidKey(s); ok {
			t.Errorf("%q taken as a uuid", s)
		}
	}
}
