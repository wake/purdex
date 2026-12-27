package teammod

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// Accepting (spec 2026-10-10-member-relay-ask §3.2): the lead's `pdx relay _<ref>` marks the open ask accepted inside
// CreateMemberRelayOp's transaction, after the op insert and before the commit.

// relayAskRow is the part of a relay_asks row the accept tests read.
type relayAskRow struct {
	State    string
	OpID     string
	ClosedAt int64
}

// openAsk stores an open ask for the fixture's member at the fixture clock (a row the old daemon wrote: nothing writes one now).
func (f *fixture) openAsk(id string) {
	f.t.Helper()
	now := f.clock.Load()
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at)
		VALUES (?, '', '', 'sid-m1', 72, 1000000, 'open', ?, ?)`, id, now, now+team.RelayAskHoldS*1000); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) ask(id string) relayAskRow {
	f.t.Helper()
	var a relayAskRow
	if err := f.m.store.db.QueryRow(`SELECT state, op_id, closed_at FROM relay_asks WHERE id = ?`, id).Scan(&a.State, &a.OpID, &a.ClosedAt); err != nil {
		f.t.Fatalf("ask %s: %v", id, err)
	}
	return a
}

func TestRelayCreate_AcceptsTheOpenAsk(t *testing.T) {
	f := gateFixture(t, false, false, 0)
	f.openAsk(rid(500))
	code, op, _ := f.createRelay(rid(501), "/tmp/10.sock", "_mem001")
	if code != 201 {
		t.Fatalf("create: %d", code)
	}
	a := f.ask(rid(500))
	if a.State != team.RelayAskAccepted || a.OpID != op.ID || a.ClosedAt == 0 {
		t.Fatalf("ask after the relay: %+v", a)
	}
}

// A create that is refused leaves the ask open (here: the member's mod is too old for a member relay).
func TestRelayCreate_ARefusedCreateLeavesTheAskOpen(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("1") // protocol 1 < MinMemberRelayModVersion
	f.openAsk(rid(510))
	if code, _, ae := f.createRelay(rid(511), "/tmp/10.sock", "_mem001"); code != 409 || ae.Error != team.ErrRelayUnsupported {
		t.Fatalf("create: %d %+v", code, ae)
	}
	if a := f.ask(rid(510)); a.State != team.RelayAskOpen || a.OpID != "" {
		t.Fatalf("ask: %+v", a)
	}
}

// A window that has passed is not accepted, even before the sweeper closes the row (D9: afterwards the relay is an
// ordinary lead-initiated one).
func TestRelayCreate_DoesNotAcceptAnAskPastItsWindow(t *testing.T) {
	f := gateFixture(t, false, false, 0)
	f.openAsk(rid(520))
	f.clock.Add(team.RelayAskHoldS*1000 + 1)
	if code, _, _ := f.createRelay(rid(521), "/tmp/10.sock", "_mem001"); code != 201 {
		t.Fatalf("create: %d", code)
	}
	if a := f.ask(rid(520)); a.State != team.RelayAskOpen || a.OpID != "" {
		t.Fatalf("ask: %+v", a)
	}
}

// Fault injection: the ask update fails → no op, no pool spend, the ask still open. Mutation gate: do the update
// outside the op transaction (or after the commit) → the op survives or the ask is accepted without an op (red).
func TestRelayCreate_AFailureAtTheAcceptRollsEverythingBack(t *testing.T) {
	disablePauseEntry(t) // this tests the held card (the legacy path); the pause that replaces it with the gate open has its own tests
	boom := errors.New("boom")
	for _, pool := range []int{2, 0} {
		f := gateFixture(t, true, true, pool)
		f.openAsk(rid(530))
		f.m.store.afterAskAccept = func(*sql.Tx) error { return boom }
		code, _, _ := f.createRelay(rid(531), "/tmp/10.sock", "_mem001")
		if code != 500 || countRelayOps(t, f) != 0 || f.rowCount("member_relay") != 0 || f.poolLeft("sid-1") != pool {
			t.Errorf("pool %d: %d, ops %d, rows %d, pool %d", pool, code, countRelayOps(t, f), f.rowCount("member_relay"), f.poolLeft("sid-1"))
		}
		if a := f.ask(rid(530)); a.State != team.RelayAskOpen || a.OpID != "" {
			t.Errorf("pool %d: ask %+v", pool, a)
		}
	}
}

// The seam runs after the update, on a path where an ask was accepted: a failure there still rolls the update back.
func TestRelayCreate_AcceptIsInsideTheTransaction(t *testing.T) {
	f := gateFixture(t, false, false, 0)
	f.openAsk(rid(540))
	var seen string
	f.m.store.afterAskAccept = func(tx *sql.Tx) error {
		tx.QueryRow(`SELECT state FROM relay_asks WHERE id = ?`, rid(540)).Scan(&seen)
		return errors.New("stop")
	}
	f.createRelay(rid(541), "/tmp/10.sock", "_mem001")
	if seen != team.RelayAskAccepted {
		t.Fatalf("the seam saw state %q; the update must already be made when it runs", seen)
	}
	if a := f.ask(rid(540)); a.State != team.RelayAskOpen {
		t.Fatalf("rolled back: %+v", a)
	}
}

// Pool 0 under unattended mode: the op is awaiting_approval with its own RQ2 row, and the ask is still accepted.
func TestRelayCreate_AcceptsTheAskWhenTheOpAwaitsApproval(t *testing.T) {
	disablePauseEntry(t) // this tests the held card (the legacy path); the pause that replaces it with the gate open has its own tests
	f := gateFixture(t, true, true, 0)
	f.openAsk(rid(550))
	code, op, _ := f.createRelay(rid(551), "/tmp/10.sock", "_mem001")
	if code != 201 || op.State != team.RelayAwaitingApproval {
		t.Fatalf("create: %d %+v", code, op)
	}
	if a := f.ask(rid(550)); a.State != team.RelayAskAccepted || a.OpID != op.ID {
		t.Fatalf("ask: %+v", a)
	}
}

// The lead accepting a final ask nobody answered resumes the member: the relay_unanswered pause goes, the member is told it was
// accepted, then the messages bounced meanwhile are listed. Mutation gate: skip leaveAskAcceptedIn in the accept -> the pause stays (red).
func TestRelayCreate_AcceptingAnUnansweredAskResumesTheMember(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("3")
	now := f.clock.Load()
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at, unanswered_at)
		VALUES (?, ?, 'op-m1', 'sid-m1', 92, 1000000, 'open', ?, ?, ?)`, rid(920), uid(1), now, team.UnansweredDeadlineMs, now+1); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.AddPause(PauseRow{SessionID: "sid-m1", Cause: team.PauseCauseUnanswered, Role: team.PauseRoleMember, TeamID: uid(1), LeadSessionID: "sid-1", Ref: "_mem001", Since: now}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_bounces (session_id, from_addr, text_hash, at, first_line) VALUES ('sid-m1', 'a', 'h1', 1, 'x')`); err != nil {
		t.Fatal(err)
	}
	code, op, ae := f.createRelay(rid(921), "/tmp/10.sock", "_mem001")
	if code != http.StatusCreated {
		t.Fatalf("relay: %d %+v", code, ae)
	}
	if _, ok := f.pauses()["sid-m1/relay_unanswered"]; ok {
		t.Fatal("the pause row is still there")
	}
	n := f.noticesOf("sid-m1")
	if len(n) < 2 || n[len(n)-2] != team.PauseResumedMemberAccepted || !strings.HasPrefix(n[len(n)-1], "[pdx team] 暫停期間有 1 則訊息被退回") {
		t.Fatalf("notices = %q, want the accepted text then the bounce list", n)
	}
	var state, opID string
	var closed int64
	if err := f.m.store.db.QueryRow(`SELECT state, op_id, closed_at FROM relay_asks WHERE id = ?`, rid(920)).Scan(&state, &opID, &closed); err != nil {
		t.Fatal(err)
	}
	if state != team.RelayAskAccepted || opID != op.ID || closed == 0 {
		t.Fatalf("ask = %s op %q closed %d, want accepted by %s", state, opID, closed, op.ID)
	}
}

// 4c review A1: when the boot cleanup failed, a leftover open ask holds relay_unanswered; a person's release must close it, not
// answer 200 with released=0. Mutation gate: drop the CloseRelayAskOf call in releaseOne → released 0, the ask stays open (red).
func TestRelease_OfAMemberALeftoverUnansweredAskPausedClosesTheAsk(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("3")
	now := f.clock.Load()
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at, unanswered_at)
		VALUES (?, ?, 'op-m1', 'sid-m1', 92, 1000000, 'open', ?, ?, ?)`, rid(930), uid(1), now, team.UnansweredDeadlineMs, now+1); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.AddPause(PauseRow{SessionID: "sid-m1", Cause: team.PauseCauseUnanswered, Role: team.PauseRoleMember, TeamID: uid(1), LeadSessionID: "sid-1", Ref: "_mem001", Since: now}); err != nil {
		t.Fatal(err)
	}
	code, raw := f.releasePaused("sid-m1", appRelease())
	if code != http.StatusOK || !strings.Contains(string(raw), `"released":1`) {
		t.Fatalf("release: %d %s, want 200 released 1", code, raw)
	}
	var state string
	var closed int64
	if err := f.m.store.db.QueryRow(`SELECT state, closed_at FROM relay_asks WHERE id = ?`, rid(930)).Scan(&state, &closed); err != nil {
		t.Fatal(err)
	}
	if state != "withdrawn" || closed == 0 {
		t.Fatalf("ask = %s closed %d, want withdrawn", state, closed)
	}
	if len(f.pauses()) != 0 {
		t.Fatalf("pauses = %+v, want none", f.pauses())
	}
}
