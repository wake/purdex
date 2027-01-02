package conversation

import (
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// recallLedger remembers the answer of a recall that pressed Up: in memory, 24 h, bounded. The key binds the answer to the
// session code and tmux instance (see recallKey), so an id reused on another session never reads this one's private text.
type recallLedger struct {
	mu sync.Mutex
	m  map[string]recallRow
}

type recallRow struct {
	status int
	a      typedAnswer
	at     time.Time
}

const maxRecallLedger = 1024

// recallKey: session code + tmux instance + client_msg_id, NUL-joined (none of them can hold a NUL). The handler requires an
// id, so the key is never empty; the owner's session id is deliberately not part of it (a replay happens before the owner is
// resolved), the code + tmux instance already identify the tmux session generation.
func recallKey(scode, inst, id string) string {
	return scode + "\x00" + inst + "\x00" + id
}

func (l *recallLedger) replay(w http.ResponseWriter, key string, now time.Time) bool {
	l.mu.Lock()
	row, ok := l.m[key]
	if ok && now.Sub(row.at) > keysTombstoneTTL {
		delete(l.m, key)
		ok = false
	}
	l.mu.Unlock()
	if ok {
		writeTyped(w, row.status, row.a)
	}
	return ok
}

func (l *recallLedger) put(key string, status int, a typedAnswer, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.m == nil {
		l.m = map[string]recallRow{}
	}
	for len(l.m) >= maxRecallLedger {
		var oldest string
		var at time.Time
		for k, v := range l.m {
			if oldest == "" || v.at.Before(at) {
				oldest, at = k, v.at
			}
		}
		delete(l.m, oldest)
	}
	l.m[key] = recallRow{status, a, now}
}

// recallTaken: by session id, the rows each recent recall brought back, which the transcript may not show as popped yet.
type recallTaken struct {
	mu sync.Mutex
	m  map[string][]takenSet
}

type takenSet struct {
	rows  []recalledRow
	until time.Time
}

// pending reports that the queue shows a row taken from sid within recallTakenTTL. It forgets nothing: a look that misses
// the rows (a transcript being rewritten or moved) does not show that the pop was written.
func (t *recallTaken) pending(sid string, queue []ccnorm.Queued, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return slices.ContainsFunc(t.m[sid], func(s takenSet) bool {
		return now.Before(s.until) && slices.ContainsFunc(queue, s.has)
	})
}

// unchanged reports that the queue is, row for row, the one a recall took from sid within recallTakenTTL: nothing was queued since.
func (t *recallTaken) unchanged(sid string, queue []ccnorm.Queued, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return slices.ContainsFunc(t.m[sid], func(s takenSet) bool {
		return now.Before(s.until) && len(queue) == len(s.rows) && !slices.ContainsFunc(queue, func(q ccnorm.Queued) bool { return !s.has(q) })
	})
}

func (s takenSet) has(q ccnorm.Queued) bool {
	return slices.ContainsFunc(s.rows, func(r recalledRow) bool { return r.At == q.At && r.Text == trimQueued(q.Text) })
}

// put adds one recall's rows and drops every session's expired ones.
func (t *recallTaken) put(sid string, rows []recalledRow, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m == nil {
		t.m = map[string][]takenSet{}
	}
	for id, sets := range t.m {
		if sets = slices.DeleteFunc(sets, func(s takenSet) bool { return !now.Before(s.until) }); len(sets) == 0 {
			delete(t.m, id)
		} else {
			t.m[id] = sets
		}
	}
	t.m[sid] = append(t.m[sid], takenSet{rows, now.Add(recallTakenTTL)})
}

// recallTakenTTL: in 9 measured Ups popAll reached the transcript within 4 s (Claude Code 2.1.358, idle host); the rest is
// room for a loaded one. Past it the rows are forgotten, so a transcript that never updates cannot block recall for good.
const recallTakenTTL = 30 * time.Second
