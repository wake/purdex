package conversation

import (
	"math"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/wake/purdex/internal/convmodel/ccnorm"
	"github.com/wake/purdex/internal/promptq"
)

// Message stages (docs/plans/2026-10-19-message-stages-step2-plan.md §1.1, spec docs/specs/2026-10-16-message-stages-spec.md):
// where each client_msg_id of a session is on its way from the App to Claude Code's transcript. The ledger is in memory
// only, like promptq's; after a daemon restart the clients fall back to matching by text and time.
//
// Per id the stages run received < filled < entered < queued < read. read, failed and recalled are terminal, a stage never
// moves back, and unknown (the outcome is not known) may still advance to queued / read by matching. The HTTP handlers write
// received .. entered, failed and unknown; observe() writes queued and read by comparing the header's queue and the
// conversation's user items with the ids still in flight; recallIDs() (stages_recall.go) writes recalled.

const (
	stageReceived = "received"
	stageFilled   = "filled"
	stageEntered  = "entered"
	stageQueued   = "queued"
	stageRead     = "read"
	stageFailed   = "failed"
	stageUnknown  = "unknown"
	stageRecalled = "recalled"
)

const (
	// maxStageText is the largest text kept for matching; a longer message is still followed, but only the clients' own
	// text-and-time matching can find it in the transcript.
	maxStageText = promptq.MaxTextBytes
	// maxStageTotal caps the texts of all in-flight ids of the daemon; past it the oldest texts are dropped first, those of
	// queued ids only when no other is left.
	maxStageTotal = 2 << 20
	// stageTextTTL: how long after the Enter the text of an id that is not queued is kept.
	stageTextTTL = 30 * time.Minute
	// stageTerminalTTL: how long a finished id stays in the ledger, so a reconnect's snapshot still shows it.
	stageTerminalTTL = promptq.LedgerTTL
	// stageIdleTTL: an id that is not queued and never finished is forgotten this long after its last change.
	stageIdleTTL = time.Hour
	// stageQueuedTTL replaces stageTextTTL and stageIdleTTL for a queued id: its message is read only when the turn ahead of
	// it ends, which can take hours.
	stageQueuedTTL = 24 * time.Hour
	// maxStageRows bounds the ids of one session (and so the work of one observe): past it the oldest finished id goes first.
	maxStageRows = 512
	// The floor (floor()) is the earliest stamp an item of an id's message may carry. With the Enter time noted it is the items'
	// own clock, so a hair of slack is enough and an earlier message with the same text is not taken; the same holds after a
	// declined Enter took that time back. With none ever noted textFrom is only the daemon's mark, and the slack is wider, except
	// for a text left in the composer (noteLeft), whose fill time is the floor with no slack.
	stageEnterSlack = 500 * time.Millisecond
	stageItemBefore = 2 * time.Second
	// An id that never reached Claude Code's queue is read by an item stamped up to this long after its Enter.
	stageItemAfter = 30 * time.Second
	// stageEnterRowMax is how long after its Enter a queue row may still be an id's message; a later one with the same text is
	// another send (a dialog may have swallowed that Enter). Measured at most 0.78 s (10 sends while Claude was answering, idle
	// host, Claude Code 2.1.358); the rest is margin for a loaded host. A loaded host and compaction were not measured.
	stageEnterRowMax = 10 * time.Second
	// maxStageUsed bounds the used-item map by count, whatever the traffic; the oldest go first.
	maxStageUsed = 4096
)

type stageRow struct {
	id           string
	arrival      uint64 // order the ids first appeared in
	stage        string
	at           time.Time
	reason, mode string
	seq          uint64 // the ledger's seq at this row's last change
	attempt      uint64 // which request owns the row's writes: bumped by claim, so a request that lost the race cannot overwrite the winner

	text     string // in flight only: what matching looks for; "" once dropped or over the cap
	textFrom time.Time
	enterAt  time.Time   // when the Enter was about to go out (the items' clock); zero when not noted or not sent
	declined bool        // a noted Enter was taken back: floor() keeps the narrow slack
	leftFrom time.Time   // the fill of a text left in the composer with no Enter ever noted: floor() is exactly this
	claim    *stageClaim // set while the id is queued: the header row that is this message
	queueAt  int64       // that row's time, kept after claim is cleared: a read still names the row
	itemID   string      // the transcript item that read it
	doneAt   time.Time   // terminal since
	changed  time.Time
}

// stageClaim names a header queue row: Claude Code gives the rows no id, so a row is its text (the id's own, kept once in
// stageRow.text) and its enqueue time.
type stageClaim struct{ at int64 }

type sessionStages struct {
	seq     uint64
	arrival uint64
	rows    map[string]*stageRow
	// lossy: the feed's queue tracker once overflowed, so what it shows is a subset of Claude Code's queue and a row that is not
	// there proves nothing. It stays set until the queue is seen empty with no id queued (the next time the two must agree), or
	// stageTextTTL after the last overflow was seen. A queued id can be older than that and still have its text: it is then
	// judged again, and is read only if an unused item with its text is there.
	lossy      bool
	lossySince time.Time
	// what the last observe saw: the transcript revision and the ledger seq after it (seenAlready)
	obsRev string
	obsSeq uint64
	// usedFloor: items stamped at or before it are never matched again (their used marker was trimmed by count).
	usedFloor int64
	used      map[string]int64 // user item ids already given to an id, with the item's time (pruned with the ids that could still match)
}

type stageLedger struct {
	mu        sync.Mutex
	sessions  map[string]*sessionStages
	gseq      uint64 // the last seq handed out, over all sessions
	textBytes int
}

// stageJSON is one stage on the wire (a conversation.stages frame and the snapshot's stages).
type stageJSON struct {
	ClientMsgID string `json:"client_msg_id"`
	Stage       string `json:"stage"`
	At          int64  `json:"at"`
	Reason      string `json:"reason,omitempty"`
	Mode        string `json:"mode,omitempty"`
	EnteredAt   int64  `json:"entered_at,omitempty"`
	QueueAt     int64  `json:"queue_at,omitempty"`
	ItemID      string `json:"item_id,omitempty"`
}

// stageItem is a user message of the transcript (source user, queued, or slash).
type stageItem struct {
	ID   string
	Text string
	At   int64 // unix ms
}

func terminalStage(s string) bool { return s == stageRead || s == stageFailed || s == stageRecalled }

var stageRank = map[string]int{stageReceived: 1, stageFilled: 2, stageEntered: 3, stageQueued: 4, stageRead: 5}

// stageAllowed says whether an id in stage cur may take stage next.
func stageAllowed(cur, next string) bool {
	switch {
	case terminalStage(cur) || cur == next:
		return false
	case next == stageUnknown || next == stageFailed:
		return cur == stageReceived || cur == stageFilled || cur == stageEntered
	case next == stageRecalled:
		return cur == stageQueued
	case cur == stageUnknown: // the outcome is not known, but matching may still find the message
		return next == stageQueued || next == stageRead
	}
	rn, ok := stageRank[next]
	return ok && rn > stageRank[cur]
}

func (l *stageLedger) session(sid string) *sessionStages {
	if l.sessions == nil {
		l.sessions = map[string]*sessionStages{}
	}
	s := l.sessions[sid]
	if s == nil {
		s = &sessionStages{rows: map[string]*stageRow{}, used: map[string]int64{}}
		l.sessions[sid] = s
	}
	return s
}

// bump records a change of row r. The seq is the ledger's, not the session's: it keeps rising when a session is swept and a
// later message of the same session id starts a new one, so a connection's cursor from before still sorts below it.
func (l *stageLedger) bump(s *sessionStages, r *stageRow, now time.Time) {
	l.gseq++
	s.seq, r.seq = l.gseq, l.gseq
	r.changed = now
}

func (l *stageLedger) dropText(r *stageRow) {
	l.textBytes -= len(r.text)
	r.text = ""
}

// begin starts following an id: its text is kept for matching (within the caps). A known live id changes nothing; an id that
// failed because nothing was sent (a lock-wait busy) starts again.
func (l *stageLedger) begin(sid, id, text string, now time.Time) uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.beginLocked(sid, id, text, now)
}

// claim is begin for the request that now holds the locks and is going to send: it takes ownership of the id's writes (the
// token it returns is the one setAttempt wants), also from an earlier request of the same id that gave up waiting.
func (l *stageLedger) claim(sid, id, text string, now time.Time) uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.beginLocked(sid, id, text, now)
	r := l.sessions[sid].rows[id]
	r.attempt++
	return r.attempt
}

// setAttempt is set for the request that owns the id: a write from a request that lost the id to a later claim is dropped.
func (l *stageLedger) setAttempt(sid, id string, attempt uint64, stage, reason, mode string, at time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		if r := s.rows[id]; r != nil && r.attempt == attempt {
			l.advanceLocked(s, r, stage, reason, mode, at)
		}
	}
}

// noteEnter records, for the request that owns the id, the time just before its Enter; zero takes it back (not sent).
func (l *stageLedger) noteEnter(sid, id string, attempt uint64, at time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		if r := s.rows[id]; r != nil && r.attempt == attempt {
			if at.IsZero() {
				// floor() must not drop: used items below it may already be forgotten
				r.declined = r.declined || !r.enterAt.IsZero()
			} else {
				r.textFrom, r.declined = at, false
			}
			r.enterAt = at
		}
	}
}

// noteLeft records, for the request that owns the id, when a fill it could not clear went into the composer: sent from the
// terminal later, its item is stamped from then on, and an earlier one with the same text is another message. A row that noted
// an Enter (declined or not) keeps its floor, and no floor ever moves back (see floor()).
func (l *stageLedger) noteLeft(sid, id string, attempt uint64, filled time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		if r := s.rows[id]; r != nil && r.attempt == attempt && r.enterAt.IsZero() && !r.declined && filled.UnixMilli() > r.floor() {
			r.leftFrom = filled
		}
	}
}

// beforeEnter says an item is older than the row's noted Enter: only the slack lets it match, so any later one is better.
func (r *stageRow) beforeEnter(at int64) bool {
	return !r.enterAt.IsZero() && at < r.enterAt.UnixMilli()
}

// floor is what this row's pairing filters on.
func (r *stageRow) floor() int64 {
	if !r.leftFrom.IsZero() {
		return r.leftFrom.UnixMilli()
	}
	return r.baseFloor()
}

// baseFloor is floor() without the raise of noteLeft. The window uses it: used items are forgotten below the window, and one
// forgotten because a row's own floor rose could be given to another id.
func (r *stageRow) baseFloor() int64 {
	if !r.enterAt.IsZero() || r.declined {
		return r.textFrom.Add(-stageEnterSlack).UnixMilli()
	}
	return r.textFrom.Add(-stageItemBefore).UnixMilli()
}

func (l *stageLedger) beginLocked(sid, id, text string, now time.Time) uint64 {
	l.sweepLocked(now)
	s := l.session(sid)
	var prev uint64
	if r, ok := s.rows[id]; ok {
		if r.stage != stageFailed {
			return r.attempt
		}
		prev = r.attempt
		l.dropText(r)
		delete(s.rows, id)
	}
	if len(s.rows) >= maxStageRows {
		l.evictRowLocked(s)
	}
	s.arrival++
	r := &stageRow{id: id, arrival: s.arrival, stage: stageReceived, at: now, textFrom: now, attempt: prev + 1}
	s.rows[id] = r
	if len(text) <= maxStageText {
		r.text = text
		l.textBytes += len(text)
		l.evictTextsLocked(r)
	}
	l.bump(s, r, now)
	return r.attempt
}

// evictRowLocked drops the session's oldest finished id, or its oldest id when none has finished.
func (l *stageLedger) evictRowLocked(s *sessionStages) {
	var victim *stageRow
	for _, r := range s.sorted() {
		if terminalStage(r.stage) {
			victim = r
			break
		}
		if victim == nil {
			victim = r
		}
	}
	if victim != nil {
		l.dropText(victim)
		delete(s.rows, victim.id)
	}
}

// evictTextsLocked drops in-flight texts (never keep's) until the total is under the cap: the oldest of the ids that are not
// queued first, then the oldest queued ones.
func (l *stageLedger) evictTextsLocked(keep *stageRow) {
	for l.textBytes > maxStageTotal {
		var oldest *stageRow
		for _, s := range l.sessions {
			for _, r := range s.rows {
				if r == keep || r.text == "" {
					continue
				}
				q := r.stage == stageQueued
				if oldest == nil || (q == (oldest.stage == stageQueued) && r.textFrom.Before(oldest.textFrom)) ||
					(!q && oldest.stage == stageQueued) {
					oldest = r
				}
			}
		}
		if oldest == nil {
			l.dropText(keep)
			return
		}
		l.dropText(oldest)
	}
}

// set moves an id to a stage if that is allowed. at is when it happened (a stage's own time, not the write's).
func (l *stageLedger) set(sid, id, stage, reason, mode string, at time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		if r := s.rows[id]; r != nil {
			l.advanceLocked(s, r, stage, reason, mode, at)
		}
	}
}

func (l *stageLedger) advanceLocked(s *sessionStages, r *stageRow, stage, reason, mode string, at time.Time) bool {
	if !stageAllowed(r.stage, stage) {
		return false
	}
	r.stage, r.at, r.reason = stage, at, reason
	if mode != "" {
		r.mode = mode
	}
	if stage == stageEntered && r.enterAt.IsZero() { // the answer can come long after the Enter
		r.textFrom = at
	}
	if terminalStage(stage) {
		l.dropText(r)
		r.claim = nil
		r.doneAt = at
	}
	l.bump(s, r, at)
	return true
}

func (s *sessionStages) sorted() []*stageRow {
	out := make([]*stageRow, 0, len(s.rows))
	for _, r := range s.rows {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].arrival < out[j].arrival })
	return out
}

func normText(s string) string { return strings.Join(strings.Fields(s), " ") }

// observe compares the header's queue (queue: Claude Code's queued rows, oldest first) and the conversation's user items with
// the ids still in flight:
//   - an id that was entered (or whose outcome is unknown) and has an unclaimed queue row with its text takes the oldest such
//     row (FIFO, as the SPA's header claim does): queued. With an Enter noted, a row stamped more than stageEnterRowMax after
//     it is not taken;
//   - a queued id whose own row left the queue is read by the oldest unused item with its text from its Enter on, or, when
//     there is none, from its floor on (queue order, never time distance, so the same text sent twice cannot swap). The
//     row's own time is no floor: Claude Code can write the enqueue record seconds after the item's stamp;
//   - an id that never reached the queue is read by the unused item with its text nearest to its Enter, inside a window;
//     items before the Enter come after all the others.
//
// lossy says the queue may be missing rows (the feed keeps at most ccnorm.MaxQueueEntries): a row that is not there then proves
// nothing, so no queued id is judged to have left. It also sweeps texts and ids that outlived their time (sweepLocked).
func (l *stageLedger) observe(sid string, queue []ccnorm.Queued, lossy bool, items []stageItem, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(now)
	s := l.sessions[sid]
	if s == nil {
		return
	}
	rows := s.sorted()
	queuedNow := false
	for _, r := range rows {
		queuedNow = queuedNow || r.stage == stageQueued
	}
	switch {
	case lossy:
		s.lossy, s.lossySince = true, now
	case s.lossy && ((len(queue) == 0 && !queuedNow) || now.Sub(s.lossySince) > stageTextTTL):
		s.lossy = false
	}
	items = l.pruneUsedLocked(s, rows, items)

	var qs []ccnorm.Queued
	for _, q := range queue {
		if q.Source == ccnorm.QueuedUser {
			qs = append(qs, q)
		}
	}
	consumed := make([]bool, len(qs))
	// stamped: a row with no time is not taken (a left text's row must be shown to be from its fill on).
	// Only a row at the header's cap was cut: one under it is a whole message, which the cut form of a longer text could equal.
	take := func(text string, at, minAt, maxAt int64, stamped bool) int {
		for i, q := range qs {
			want := text
			if utf8.RuneCountInString(q.Text) >= ccnorm.MaxQueuedText {
				want = ccnorm.ShownQueued(text)
			}
			if !consumed[i] && normText(q.Text) == normText(want) && (at < 0 || q.At == at) && (q.At >= minAt || q.At == 0 && !stamped) && q.At <= maxAt {
				return i
			}
		}
		return -1
	}

	// 1. queued ids: is their row still there?
	var left []*stageRow
	for _, r := range rows {
		if r.stage != stageQueued || r.claim == nil || r.text == "" {
			continue
		}
		if i := take(r.text, r.claim.at, 0, math.MaxInt64, false); i >= 0 {
			consumed[i] = true
		} else if !s.lossy {
			left = append(left, r)
		}
	}
	// 2. ids that left the queue are read by their items, oldest first
	for _, r := range left {
		text := normText(r.text)
		from := r.floor()
		var pick *stageItem
		for i, it := range items {
			if _, taken := s.used[it.ID]; taken || it.At < from || normText(it.Text) != text {
				continue
			}
			if !r.beforeEnter(it.At) {
				pick = &items[i]
				break
			}
			if pick == nil {
				pick = &items[i]
			}
		}
		if pick != nil {
			s.used[pick.ID] = pick.At
			r.itemID = pick.ID
			l.advanceLocked(s, r, stageRead, "", "", now)
		}
	}
	// 3. entered / unknown ids claim a queue row, or are read straight away
	var unclaimed []*stageRow
	for _, r := range rows {
		if (r.stage != stageEntered && r.stage != stageUnknown) || r.text == "" {
			continue
		}
		maxAt := int64(math.MaxInt64)
		if !r.enterAt.IsZero() {
			maxAt = r.enterAt.Add(stageEnterRowMax).UnixMilli()
		}
		if i := take(r.text, -1, r.floor(), maxAt, !r.leftFrom.IsZero()); i >= 0 {
			consumed[i] = true
			r.claim = &stageClaim{at: qs[i].At}
			r.queueAt = qs[i].At
			l.advanceLocked(s, r, stageQueued, "", "", now)
			continue
		}
		unclaimed = append(unclaimed, r)
	}
	l.readIdleLocked(s, unclaimed, items, now)
	s.trimUsed()
}

// windowFromOf is the time before which no item can be an in-flight id's message (ms): the earliest base floor of the rows
// that still wait for one. found is false when no id does.
func windowFromOf(rows []*stageRow) (from int64, found bool) {
	for _, r := range rows {
		if terminalStage(r.stage) || r.text == "" {
			continue
		}
		f := r.baseFloor()
		if !found || f < from {
			from, found = f, true
		}
	}
	return from, found
}

// windowFrom is windowFromOf for a session: the caller reads only the transcript items from there on.
func (l *stageLedger) windowFrom(sid string) (int64, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		return windowFromOf(s.sorted())
	}
	return 0, false
}

// seenAlready says the last observe of the session saw this transcript revision and the session's ledger has not changed since,
// so another one would find nothing (the connections of one session share the work). An observer takes sessionSeq BEFORE it
// reads anything and hands it to markSeen: a change that lands while it works (a new id entering) leaves the session's seq
// ahead of the mark, so the next look still happens.
func (l *stageLedger) seenAlready(sid, rev string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.sessions[sid]
	return s != nil && s.obsRev != "" && s.obsRev == rev && s.obsSeq == s.seq
}

// sessionSeq is the seq of the session's last change (0 for a session the ledger does not hold).
func (l *stageLedger) sessionSeq(sid string) uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		return s.seq
	}
	return 0
}

func (l *stageLedger) markSeen(sid, rev string, seq uint64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.sessions[sid]; s != nil {
		s.obsRev, s.obsSeq = rev, seq
	}
}

// pruneUsedLocked forgets the used items no id in flight could still be given (they are older than every window), and returns
// the items that still could be: the matching below scans only those.
func (l *stageLedger) pruneUsedLocked(s *sessionStages, rows []*stageRow, items []stageItem) []stageItem {
	minFrom, found := windowFromOf(rows)
	if !found {
		clear(s.used)
		return nil
	}
	for id, at := range s.used {
		if at < minFrom {
			delete(s.used, id)
		}
	}
	s.trimUsed()
	kept := items[:0:0]
	for _, it := range items {
		if it.At >= minFrom && it.At > s.usedFloor {
			kept = append(kept, it)
		}
	}
	return kept
}

// trimUsed keeps the used-item map within maxStageUsed entries, dropping the oldest items first.
func (s *sessionStages) trimUsed() {
	over := len(s.used) - maxStageUsed
	if over <= 0 {
		return
	}
	type usedAt struct {
		id string
		at int64
	}
	all := make([]usedAt, 0, len(s.used))
	for id, at := range s.used {
		all = append(all, usedAt{id, at})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].at < all[j].at })
	// Nothing at or before the floor is matched again, so a trimmed item cannot be given out twice. A cut that falls inside one
	// millisecond keeps that whole millisecond (the map may run over by the items of one millisecond) and puts the floor just
	// below it: its used items stay marked and its unused ones stay matchable.
	cut, end := all[over-1].at, over
	if over < len(all) && all[over].at == cut {
		for end > 0 && all[end-1].at == cut {
			end--
		}
		cut--
		if end == 0 { // the whole map is one millisecond: the hard bound wins, and that millisecond is shut
			end, cut = over, all[over-1].at
		}
	}
	for _, u := range all[:end] {
		delete(s.used, u.id)
	}
	s.usedFloor = max(s.usedFloor, cut)
}

// readIdleLocked pairs ids that never queued with the items that are their messages: same text, the item inside the window
// around the Enter, items from the Enter on first, then the nearest, one to one.
func (l *stageLedger) readIdleLocked(s *sessionStages, rows []*stageRow, items []stageItem, now time.Time) {
	type pair struct {
		r    *stageRow
		it   int
		dist int64
	}
	var pairs []pair
	for _, r := range rows {
		text := normText(r.text)
		from := r.floor()
		to := r.textFrom.UnixMilli() + stageItemAfter.Milliseconds()
		for i, it := range items {
			if _, taken := s.used[it.ID]; taken || it.At < from || it.At > to || normText(it.Text) != text {
				continue
			}
			d := it.At - r.textFrom.UnixMilli()
			if d < 0 {
				d = -d
			}
			pairs = append(pairs, pair{r, i, d})
		}
	}
	sort.Slice(pairs, func(a, b int) bool {
		if x, y := pairs[a].r.beforeEnter(items[pairs[a].it].At), pairs[b].r.beforeEnter(items[pairs[b].it].At); x != y {
			return y
		}
		if pairs[a].dist != pairs[b].dist {
			return pairs[a].dist < pairs[b].dist
		}
		if pairs[a].it != pairs[b].it {
			return pairs[a].it < pairs[b].it
		}
		return pairs[a].r.arrival < pairs[b].r.arrival
	})
	done := map[string]bool{}
	for _, p := range pairs {
		id := items[p.it].ID
		if done[p.r.id] {
			continue
		}
		if _, taken := s.used[id]; taken {
			continue
		}
		s.used[id] = items[p.it].At
		done[p.r.id] = true
		p.r.itemID = id
		l.advanceLocked(s, p.r, stageRead, "", "", now)
	}
}

// sweepLocked drops texts and rows that outlived their time (stageQueuedTTL for a queued id), over every session.
func (l *stageLedger) sweepLocked(now time.Time) {
	for sid, s := range l.sessions {
		for id, r := range s.rows {
			textTTL, idleTTL := stageTextTTL, stageIdleTTL
			if r.stage == stageQueued {
				textTTL, idleTTL = stageQueuedTTL, stageQueuedTTL
			}
			switch {
			case terminalStage(r.stage) && now.Sub(r.doneAt) > stageTerminalTTL,
				!terminalStage(r.stage) && now.Sub(r.changed) > idleTTL:
				l.dropText(r)
				delete(s.rows, id)
			case r.text != "" && now.Sub(r.textFrom) > textTTL:
				l.dropText(r)
			}
		}
		if len(s.rows) == 0 {
			delete(l.sessions, sid)
		}
	}
}

func (r *stageRow) json() stageJSON {
	out := stageJSON{ClientMsgID: r.id, Stage: r.stage, At: r.at.UnixMilli(), Reason: r.reason, Mode: r.mode, ItemID: r.itemID}
	if !r.enterAt.IsZero() {
		out.EnteredAt = r.enterAt.UnixMilli()
	}
	if r.stage == stageQueued || r.stage == stageRead { // a recalled row is gone from the queue
		out.QueueAt = r.queueAt
	}
	return out
}

// snapshot is the latest stage of every id of the session, with the seq the ledger is at (the baseline of a connection).
func (l *stageLedger) snapshot(sid string, now time.Time) ([]stageJSON, uint64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(now)
	s := l.sessions[sid]
	if s == nil {
		return []stageJSON{}, l.gseq
	}
	out := make([]stageJSON, 0, len(s.rows))
	for _, r := range s.sorted() {
		out = append(out, r.json())
	}
	return out, l.gseq
}

// since is the stages that changed after seq (one entry per id, in the order they changed) and the seq to remember: the
// cursor never goes back, and it stays where it was when nothing changed.
func (l *stageLedger) since(sid string, after uint64, now time.Time) ([]stageJSON, uint64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.sessions[sid]
	if s == nil || s.seq <= after {
		return nil, after
	}
	var rs []*stageRow
	for _, r := range s.rows {
		if r.seq > after {
			rs = append(rs, r)
		}
	}
	if len(rs) == 0 {
		return nil, after
	}
	sort.Slice(rs, func(i, j int) bool { return rs[i].seq < rs[j].seq })
	out := make([]stageJSON, len(rs))
	for i, r := range rs {
		out[i] = r.json()
	}
	return out, s.seq
}

// seqOf is the ledger's current seq: a connection that starts here hears every later change of any session.
func (l *stageLedger) seqOf(sid string) uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.gseq
}

// inFlight says whether any id of the session could still change by matching (entered, unknown or queued, text kept).
func (l *stageLedger) inFlight(sid string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.sessions[sid]
	if s == nil {
		return false
	}
	for _, r := range s.rows {
		if r.stage == stageQueued || ((r.stage == stageEntered || r.stage == stageUnknown) && r.text != "") {
			return true
		}
	}
	return false
}
