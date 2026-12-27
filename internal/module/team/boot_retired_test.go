package teammod

import (
	"context"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// retiredResidue seeds what the retired auto relay can leave behind, with unattended ON and every pause of the CURRENT on-period
// (so the later "pauses" boot step does not resolve them: only the "auto relay retired" step can): an open ask that has lapsed into
// a relay_unanswered pause (seeded with SQL and AddPause), an open self_relay card and a member_relay card each with an op awaiting approval, a quota-paused solo
// session whose mod speaks reask, a member paused by its lead, and a bounced message.
func retiredResidue(t *testing.T) *fixture {
	t.Helper()
	f := newFixture(t)
	f.memberTeam("5")
	f.m.modSeen["sid-solo"] = helloInfo{ModVersion: "5", Agent: "claude", At: f.clock.Load()}

	// a second member: a member's own relay withdraws its ask, so the member_relay card is for another one
	m2 := newMember("op-m2", uid(1), "sid-m2", "_mem002", f.clock.Load())
	m2.ProcStart, m2.PaneID = memStart, "%2"
	if err := f.m.store.InsertMember(m2); err != nil {
		t.Fatal(err)
	}
	f.liveMember("sid-m2", "_mem002", "two", "self/w-two", "tm-2")
	f.origins.setInbox("sid-m2", "/tmp/m2.sock")
	if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: "sid-m2", ModVersion: "5", Agent: "cc"}); code != http.StatusOK {
		t.Fatalf("hello: %d %s", code, body)
	}

	// a third member holds an ordinary open ask (never lapsed into a pause)
	m3 := newMember("op-m3", uid(1), "sid-m3", "_mem003", f.clock.Load())
	m3.ProcStart, m3.PaneID = memStart, "%3"
	if err := f.m.store.InsertMember(m3); err != nil {
		t.Fatal(err)
	}
	f.liveMember("sid-m3", "_mem003", "three", "self/w-three", "tm-3")
	f.origins.setInbox("sid-m3", "/tmp/m3.sock")
	if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: "sid-m3", ModVersion: "5", Agent: "cc"}); code != http.StatusOK {
		t.Fatalf("hello: %d %s", code, body)
	}

	// sid-m1's final ask lapsed into the member's relay_unanswered pause; sid-m3's ask is an ordinary open one
	now0 := f.clock.Load()
	for _, a := range []struct {
		id, sid, spawn string
		unanswered     int64
	}{{rid(900), "sid-m1", "op-m1", now0 + 1}, {rid(901), "sid-m3", "op-m3", 0}} {
		if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at, unanswered_at)
			VALUES (?, ?, ?, ?, 91, 1000000, 'open', ?, ?, ?)`, a.id, uid(1), a.spawn, a.sid, now0, now0+team.RelayAskHoldS*1000, a.unanswered); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.m.store.AddPause(PauseRow{SessionID: "sid-m1", Cause: team.PauseCauseUnanswered, Role: team.PauseRoleMember, TeamID: uid(1), LeadSessionID: "sid-1", Ref: "_mem001", Since: now0}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_outbox (session_id, kind, text, created_at) VALUES ('sid-m1', ?, ?, ?)`, team.PauseOutboxNotice, team.PauseNoticeUnansweredMember, now0); err != nil {
		t.Fatal(err)
	}

	f.finalCard("sid-1", 75) // an open self_relay card with its op awaiting approval (made before unattended is on, which approves at once)
	f.setPool("sid-1", 0)
	f.setQuota("sid-1", 5)
	f.unatt.set(true)
	f.qrule.set(true, nil)
	disablePauseEntry(t) // today's held card, not the quota pause that replaces it
	if code, _, ae := f.createRelay(rid(401), "/tmp/10.sock", "_mem002"); code != 201 {
		t.Fatalf("member relay: %d %+v", code, ae)
	}

	st, _ := f.unatt.Unattended()
	now := f.clock.Load()
	for _, p := range []PauseRow{
		{SessionID: "sid-solo", Cause: team.PauseCauseQuota, Role: team.PauseRoleSolo, OnSince: st.Since, Since: now},
		{SessionID: "sid-m1", Cause: team.PauseCauseLead, Role: team.PauseRoleMember, TeamID: uid(1), LeadSessionID: "sid-1", Ref: "_mem001", OnSince: st.Since, Since: now},
	} {
		if _, err := f.m.store.AddPause(p); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_bounces (session_id, from_addr, text_hash, at, first_line) VALUES ('sid-solo', 'a/b', 'h', 1, 'hi')`); err != nil {
		t.Fatal(err)
	}
	return f
}

// skipRetiredStep keeps a test of the boot's other steps on its self_relay cards: the "auto relay retired" step would cancel them
// before those steps look at them (until the code that approves or reconciles them is deleted).
func (f *fixture) skipRetiredStep() { f.m.bootSkip = map[string]bool{"auto relay retired": true} }

// drainAll empties the fixture subscriber and says how many events of any type it held.
func (f *fixture) drainAll() int {
	n := 0
	for {
		select {
		case <-f.sub.SendCh():
			n++
		default:
			return n
		}
	}
}

func (f *fixture) count(q string) int {
	f.t.Helper()
	var n int
	if err := f.m.store.db.QueryRow(q).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

// anyPausedInRoster reports whether the roster built now shows any lead or member as paused.
func (f *fixture) anyPausedInRoster() bool {
	f.t.Helper()
	r, err := f.m.buildRoster()
	if err != nil {
		f.t.Fatal(err)
	}
	for _, tr := range r.Teams {
		if tr.Lead.Paused != nil {
			return true
		}
		for _, mem := range tr.Members {
			if mem.Paused != nil {
				return true
			}
		}
	}
	return false
}

// The step cancels the open cards (not approves: it runs before "unattended"), withdraws the asks, ends every pause with its
// "resumed" notice and reask, and the roster stops showing a pause. Mutation gates: move the step after "unattended" → the cards
// are approved (red); drop any of its three parts → that part's assertion is red.
func TestBootRetired_ClearsTheResidueEvenWithUnattendedOn(t *testing.T) {
	f := retiredResidue(t)
	if !f.anyPausedInRoster() {
		t.Fatal("fixture: the roster shows no pause before the boot")
	}
	if f.count(`SELECT COUNT(*) FROM relay_asks WHERE state = 'open'`) != 2 || f.rowCount("self_relay") != 1 || f.rowCount("member_relay") != 1 {
		t.Fatalf("fixture: open asks %d, self_relay cards %d, member_relay cards %d, want 2, 1, 1",
			f.count(`SELECT COUNT(*) FROM relay_asks WHERE state = 'open'`), f.rowCount("self_relay"), f.rowCount("member_relay"))
	}
	f.m.rosterFlush()
	w := f.watchRoster()

	if err := f.m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer f.m.Stop(context.Background())

	if n := f.count(`SELECT COUNT(*) FROM relay_asks WHERE state = 'open'`); n != 0 {
		t.Fatalf("%d asks still open", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM relay_asks WHERE state = 'withdrawn' AND reason = 'retired'`); n != 2 {
		t.Fatalf("asks withdrawn as retired = %d, want 2", n)
	}
	for _, kind := range []string{"self_relay", "member_relay"} {
		if n := f.count(`SELECT COUNT(*) FROM approval_requests WHERE kind = '` + kind + `' AND state = 'cancelled'`); n != 1 {
			t.Fatalf("%s cards cancelled = %d, want 1 (approved would mean the unattended step ran first)", kind, n)
		}
	}
	if n := f.count(`SELECT COUNT(*) FROM approval_requests WHERE state = 'approved' AND kind != 'lead'`); n != 0 {
		t.Fatalf("%d relay cards approved", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM relay_ops WHERE state = 'awaiting_approval'`); n != 0 {
		t.Fatalf("%d ops still awaiting approval", n)
	}
	if f.count(`SELECT COUNT(*) FROM session_pauses`) != 0 || f.count(`SELECT COUNT(*) FROM pause_bounces`) != 0 {
		t.Fatalf("pauses left: %+v", f.pauses())
	}
	var resumed, reask bool
	for _, o := range f.outbox() {
		if o.Session == "sid-solo" && o.Kind == team.PauseOutboxReask {
			reask = true
		}
		if o.Session == "sid-solo" && o.Kind == team.PauseOutboxNotice {
			resumed = true
		}
	}
	if !resumed || !reask {
		t.Fatalf("outbox for the solo session: resumed notice %v, reask %v; outbox = %+v", resumed, reask, f.outbox())
	}
	if f.anyPausedInRoster() {
		t.Fatal("the roster still shows a pause")
	}
	changed := 0
	for _, ev := range w.drain() {
		if ev.Op == "changed" {
			changed++
		}
	}
	if changed == 0 {
		t.Fatal("no roster `changed` was published for the cleared pauses")
	}
}

// A second boot over the cleaned data does nothing: no log line, no roster event, the same rows.
func TestBootRetired_ASecondRunFindsNothing(t *testing.T) {
	f := retiredResidue(t)
	f.m.retireAutoRelay()
	f.m.rosterFlush() // what the first run signalled is published before the watch starts
	f.drainAll()
	logs := f.logs()
	w := f.watchRoster()
	before := f.count(`SELECT COUNT(*) FROM approval_requests WHERE state = 'cancelled'`)
	outbox := len(f.outbox())

	f.m.retireAutoRelay()

	if f.drainAll() != 0 {
		t.Fatal("a clean run broadcast an event")
	}
	if l := logs(); len(l) != 0 {
		t.Fatalf("log lines on a clean run: %q", l)
	}
	w.none("a clean run")
	if f.count(`SELECT COUNT(*) FROM approval_requests WHERE state = 'cancelled'`) != before || len(f.outbox()) != outbox {
		t.Fatal("a second run changed data")
	}
}

// A database with no residue: nothing logged, nothing announced.
func TestBootRetired_ACleanDatabaseIsSilent(t *testing.T) {
	f := newFixture(t)
	logs := f.logs()
	w := f.watchRoster()
	f.m.retireAutoRelay()
	if l := logs(); len(l) != 0 {
		t.Fatalf("log lines on a clean database: %q", l)
	}
	w.none("a clean database")
	if f.drainAll() != 0 {
		t.Fatal("an event was broadcast on a clean database")
	}
}

// Other kinds of card are not the retired relay's: one left open stays open, unlogged and unannounced.
// Mutation gate: drop the kind filter in retireAutoRelay → the card is cancelled (red).
func TestBootRetired_LeavesOtherCardKindsAlone(t *testing.T) {
	f := newFixture(t)
	a := f.create(uid(5)) // a lead request; unattended is off, so it stays open
	logs := f.logs()
	f.drainAll()

	f.m.retireAutoRelay()

	if got, _, _ := f.m.store.Get(a.ID); got.State != team.StateOpen {
		t.Fatalf("lead card state = %s, want open", got.State)
	}
	if l := logs(); len(l) != 0 {
		t.Fatalf("log lines: %q", l)
	}
	if f.drainAll() != 0 {
		t.Fatal("an event was broadcast")
	}
}

// The column on an old relay_asks table. Mutation gate: skip the ensureColumn -> opening a pre-RT-2b database fails (red).
func TestRelayAsks_UnansweredAtColumnOnAnOldTable(t *testing.T) {
	s := openTestStore(t)
	if _, err := s.db.Exec(`ALTER TABLE relay_asks DROP COLUMN unanswered_at`); err != nil {
		t.Fatalf("drop: %v", err)
	}
	if _, err := s.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at) VALUES ('a-1', 't', 'op', 's', 90, 1, 'open', 1, 2)`); err != nil {
		t.Fatal(err)
	}
	if err := ensureColumn(s.db, "relay_asks", "unanswered_at", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		t.Fatal(err)
	}
	var pct int
	var unanswered int64
	if err := s.db.QueryRow(`SELECT used_pct, unanswered_at FROM relay_asks WHERE id = 'a-1'`).Scan(&pct, &unanswered); err != nil || unanswered != 0 || pct != 90 {
		t.Fatalf("old row = %d %d err=%v", pct, unanswered, err)
	}
}
