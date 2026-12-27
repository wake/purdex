package teammod

import (
	"database/sql"
	"errors"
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

// Fault injection: the ask update fails → no op, the ask still open. Mutation gate: do the update
// outside the op transaction (or after the commit) → the op survives or the ask is accepted without an op (red).
func TestRelayCreate_AFailureAtTheAcceptRollsEverythingBack(t *testing.T) {
	boom := errors.New("boom")
	f := newFixture(t)
	f.memberTeam("2")
	f.openAsk(rid(530))
	f.m.store.afterAskAccept = func(*sql.Tx) error { return boom }
	code, _, _ := f.createRelay(rid(531), "/tmp/10.sock", "_mem001")
	if code != 500 || countRelayOps(t, f) != 0 {
		t.Errorf("%d, ops %d", code, countRelayOps(t, f))
	}
	if a := f.ask(rid(530)); a.State != team.RelayAskOpen || a.OpID != "" {
		t.Errorf("ask %+v", a)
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
