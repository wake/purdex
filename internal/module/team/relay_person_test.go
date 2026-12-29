// internal/module/team/relay_person_test.go — a person's own /relay is direct (relay/team rules v2, RT-1a T2): no card, no quota.
package teammod

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

func (f *fixture) beginPerson(sid, token string) (int, []byte) {
	f.t.Helper()
	r := manualReq(sid)
	r.PersonToken = token
	return f.do(http.MethodPost, "/api/relay/begin", r)
}

func (f *fixture) personOpened(sid string) team.RelayBeginResponse {
	f.t.Helper()
	tok := f.mintPerson(sid, team.PersonCmdRelay)
	code, body := f.beginPerson(sid, tok.Token)
	if code != http.StatusCreated {
		f.t.Fatalf("person begin %s: %d %s", sid, code, body)
	}
	var out team.RelayBeginResponse
	if err := json.Unmarshal(body, &out); err != nil {
		f.t.Fatal(err)
	}
	return out
}

// approvedByPerson fails unless the op is claimed and its row approved by the person, with no card ever announced as open.
func (f *fixture) approvedByPerson(out team.RelayBeginResponse) {
	f.t.Helper()
	if op := f.op(out.Op.ID); op.State != team.RelayClaimed {
		f.t.Fatalf("op = %s, want claimed", op.State)
	}
	a, ok, err := f.m.store.Get(out.RequestID)
	if err != nil || !ok {
		f.t.Fatalf("row: %v %v", ok, err)
	}
	if a.State != team.StateApproved || a.DecidedBy == nil || a.DecidedBy.Kind != team.ClientKindPerson || a.DecidedBy.Label != team.PersonLabel {
		f.t.Fatalf("row = %s by %+v, want approved by the person", a.State, a.DecidedBy)
	}
	if a.Grant != nil { // a grant belongs to a lead row
		f.t.Fatalf("the self_relay row carries a grant: %+v", a.Grant)
	}
}

// Mutation gate: route a person begin to the card path (ignore the token) → the row is open (red).
func TestPersonRelay_BeginIsApprovedAtOnce(t *testing.T) {
	f := newFixture(t)
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	code, body := f.beginPerson("sid-1", tok.Token)
	if code != http.StatusCreated {
		t.Fatalf("person begin: %d %s", code, body)
	}
	var out team.RelayBeginResponse
	_ = json.Unmarshal(body, &out)
	f.approvedByPerson(out)
	if f.m.validPerson("sid-1", team.PersonCmdRelay, tok.Token) {
		t.Fatal("the token is still good after the relay was written")
	}
	if got := f.countOps("opened"); got != 0 {
		t.Fatalf("%d opened broadcast(s): a person's relay is announced closed only", got)
	}
}

// Mutation gate: send a person begin through the unattended branch → quota is spent / the session is paused (red).
func TestPersonRelay_UnattendedWithNoQuotaStillApprovedAndSpendsNothing(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	f.legacyQuotaRow() // a database upgraded from before phase 7 still holds the row
	out := f.personOpened("sid-1")
	f.approvedByPerson(out)
	if got := f.selfLeft("sid-1"); got != 0 {
		t.Fatalf("self_left = %d, want 0 unchanged", got)
	}
	// and with quota left, none is spent
	g := newFixture(t)
	g.unatt.set(true)
	g.setQuota("sid-1", 2)
	g.approvedByPerson(g.personOpened("sid-1"))
	if got := g.selfLeft("sid-1"); got != 2 {
		t.Fatalf("self_left = %d, want 2 (nothing spent)", got)
	}
}

// Mutation gate: make closeSelfRelayApprovedIn spend a unit of relay_quotas unconditionally -> the 0 row refuses the approve (red).
// The stored row is a leftover of the retired quota rule (SQL, not a helper): a manual /relay neither reads nor writes it.
func TestPersonRelay_AStoredZeroQuotaRowIsUntouchedByAManualRelay(t *testing.T) {
	f := newFixture(t)
	f.unatt.set(true)
	f.legacyQuotaRow()                          // a database upgraded from before phase 7 still holds the row
	f.approvedByPerson(f.personOpened("sid-1")) // personOpened insists on 201
	var left, pool int
	var at, rev int64
	if err := f.m.store.db.QueryRow(`SELECT self_left, member_pool_left, updated_at, rev FROM relay_quotas WHERE root_session_id = 'sid-1'`).Scan(&left, &pool, &at, &rev); err != nil {
		t.Fatal(err)
	}
	if left != 0 || pool != 0 || at != 7 || rev != 3 {
		t.Fatalf("row = %d %d %d %d, want 0 0 7 3 untouched", left, pool, at, rev)
	}
}

// Mutation gate: apply the switch refusals to a person begin → 409 self_relay_off / self_relay_paused (red).
func TestPersonRelay_TheSwitchesDoNotApply(t *testing.T) {
	for _, sw := range everySwitch {
		f := newFixture(t)
		f.switches.set(sw)
		f.approvedByPerson(f.personOpened("sid-1"))
	}
	f := newFixture(t)
	if err := f.m.store.SetSelfRelayPaused("sid-1", true, f.clock.Load()); err != nil { // /relay off
		t.Fatal(err)
	}
	f.approvedByPerson(f.personOpened("sid-1"))
}

func TestPersonRelay_AMemberIsApproved_AndOneBeingKilledIsRefused(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	f.approvedByPerson(f.personOpened("sid-1"))

	g := newFixture(t)
	g.makeMember("sid-1")
	if _, err := g.m.store.db.Exec(`UPDATE team_members SET state = 'killing' WHERE session_id = 'sid-1'`); err != nil {
		t.Fatal(err)
	}
	tok := g.mintPerson("sid-1", team.PersonCmdRelay)
	code, body := g.beginPerson("sid-1", tok.Token)
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrRelayUnsupported {
		t.Fatalf("a member being killed: %d %s, want 409 %s", code, body, team.ErrRelayUnsupported)
	}
}

func TestPersonRelay_ABadTokenWritesNothing(t *testing.T) {
	f := newFixture(t)
	code, body := f.beginPerson("sid-1", "deadbeef")
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrPersonTokenInvalid {
		t.Fatalf("bad token: %d %s, want 409 %s", code, body, team.ErrPersonTokenInvalid)
	}
	if n := f.opCount(); n != 0 {
		t.Fatalf("%d op(s) after a refused token", n)
	}
	// a token for another command is just as bad
	tok := f.mintPerson("sid-1", team.PersonCmdLead)
	if code, body := f.beginPerson("sid-1", tok.Token); code != http.StatusConflict {
		t.Fatalf("a lead token on /relay: %d %s", code, body)
	}
}

func TestPersonRelay_AReplayAfterTheTokenIsSpentReturnsTheSameOp(t *testing.T) {
	f := newFixture(t)
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	r := manualReq("sid-1")
	r.RequestID = uid(7)
	r.PersonToken = tok.Token
	code, body := f.do(http.MethodPost, "/api/relay/begin", r)
	if code != http.StatusCreated {
		t.Fatalf("first: %d %s", code, body)
	}
	var first team.RelayBeginResponse
	_ = json.Unmarshal(body, &first)
	code, body = f.do(http.MethodPost, "/api/relay/begin", r)
	var again team.RelayBeginResponse
	_ = json.Unmarshal(body, &again)
	if code != http.StatusCreated || again.Op.ID != first.Op.ID {
		t.Fatalf("replay: %d %s, want the first op %s", code, body, first.Op.ID)
	}
}

// A begin replayed with the same request id but without the person's token is no retry: it is refused like any begin without one.
// Mutation gate: let replayOfBegin answer without a token → 409 bad_request, or the op itself (red).
func TestPersonRelay_AReplayWithoutThePersonIsSelfRelayOff(t *testing.T) {
	f := newFixture(t)
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	r := manualReq("sid-1")
	r.RequestID = uid(8)
	r.PersonToken = tok.Token
	if code, body := f.do(http.MethodPost, "/api/relay/begin", r); code != http.StatusCreated {
		t.Fatalf("first: %d %s", code, body)
	}
	r.PersonToken = ""
	code, body := f.do(http.MethodPost, "/api/relay/begin", r)
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrSelfRelayOff {
		t.Fatalf("replay without the token: %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
	}
}

// The person's token is spent only when the relay is committed (codex attack): a refusal or a storage failure costs nothing.
// Mutation gate: spend at the check (consume up front) → the token is dead after the failure (red).
func TestPersonRelay_ATokenSurvivesARefusalAndAStorageFailure(t *testing.T) {
	f := newFixture(t)
	f.makeMember("sid-1")
	if _, err := f.m.store.db.Exec(`UPDATE team_members SET state = 'killing' WHERE session_id = 'sid-1'`); err != nil {
		t.Fatal(err)
	}
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	if code, _ := f.beginPerson("sid-1", tok.Token); code != http.StatusConflict {
		t.Fatalf("a member being killed: %d, want 409", code)
	}
	if !f.m.validPerson("sid-1", team.PersonCmdRelay, tok.Token) {
		t.Fatal("the token was spent by a refused request")
	}

	g := newFixture(t)
	if _, err := g.m.store.db.Exec(`DROP TABLE relay_ops`); err != nil {
		t.Fatal(err)
	}
	tok = g.mintPerson("sid-1", team.PersonCmdRelay)
	if code, _ := g.beginPerson("sid-1", tok.Token); code != http.StatusInternalServerError {
		t.Fatalf("storage failure: %d, want 500", code)
	}
	if !g.m.validPerson("sid-1", team.PersonCmdRelay, tok.Token) {
		t.Fatal("the token was spent by a failed request")
	}
}

// The table does not keep dead tokens (codex attack): spent ones go at once, expired ones at the next touch. Mutation gate: keep
// consumed tokens in the table → the length stays above 1 (red).
func TestPerson_TheTableForgetsSpentAndExpiredTokens(t *testing.T) {
	f := newFixture(t)
	for i := 0; i < 50; i++ {
		f.mintPerson("sid-1", team.PersonCmdRelay) // the cap keeps four, but the other sessions are many
		f.m.persons.mint("churn-"+uid(i), team.PersonCmdRelay, 60, f.clock.Load())
	}
	f.clock.Add(61_000)
	last := f.mintPerson("sid-1", team.PersonCmdRelay)
	f.m.persons.mu.Lock()
	n := len(f.m.persons.live)
	f.m.persons.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d tokens live after everything else expired, want 1", n)
	}
	if !f.m.consumePerson("sid-1", team.PersonCmdRelay, last.Token) {
		t.Fatal("the live token was lost")
	}
	f.m.persons.mu.Lock()
	n = len(f.m.persons.live)
	f.m.persons.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d tokens after the last was spent, want 0", n)
	}
}

// createPersonSelfRelay runs the store's person path (CreateSelfRelayApproved) for sid-1 with a payload edited by edit, seam running
// inside the transaction between the inserts and the approve.
func createPersonSelfRelay(t *testing.T, s *Store, edit func(*team.SelfRelayPayload), seam func(*sql.Tx) error) (team.RelayOp, team.RelayOp, team.Approval, error) {
	t.Helper()
	op := selfOp("op-1", "sid-1", "_abc123", 1000)
	a := selfRelayRow(op)
	p := team.SelfRelayPayload{OpID: op.ID, UsedPercentage: 72.4, Window: 200_000, Manual: true, Person: true}
	edit(&p)
	a.Payload, _ = json.Marshal(p)
	s.afterApprovedInsert = seam
	_, claimed, err := s.CreateSelfRelayApproved(op, a, "h1", unattendedClose(2000, nil))
	return op, claimed, a, err
}

// The reused fresh half is checked again inside the approve's transaction (a compaction or a sweep takes no createMu).
func TestCreateSelfRelayApproved_AReusedHalfGoneInsideTheTransactionIsStale(t *testing.T) {
	for _, gone := range []bool{false, true} {
		s := openTestStore(t)
		if _, err := s.db.Exec(`INSERT INTO relay_fresh_half (session_id, op_id, path, written_at) VALUES ('sid-1', 'op-old', '/p', 1)`); err != nil {
			t.Fatal(err)
		}
		op, claimed, a, err := createPersonSelfRelay(t, s, func(p *team.SelfRelayPayload) { p.ReuseOp = "op-old" }, func(tx *sql.Tx) error {
			if !gone {
				return nil
			}
			_, err := tx.Exec(`DELETE FROM relay_fresh_half WHERE session_id = 'sid-1'`)
			return err
		})
		if !gone {
			if err != nil || claimed.State != team.RelayClaimed {
				t.Fatalf("half still there: op %s err=%v, want claimed", claimed.State, err)
			}
			continue
		}
		if !errors.Is(err, ErrReuseStale) {
			t.Fatalf("err = %v, want ErrReuseStale", err)
		}
		assertNothingWritten(t, s, a.ID, op.ID)
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM relay_fresh_half WHERE session_id = 'sid-1' AND op_id = 'op-old'`).Scan(&n); err != nil || n != 1 {
			t.Fatalf("fresh rows = %d err=%v, want the delete rolled back", n, err)
		}
	}
}

// The same race through the route (#4279): the half passes the begin's own check and is gone inside the transaction. It is the 409 that
// check answers, so the mod begins again without the half; nothing is written and the token is still good.
// Mutation gate: drop beginPerson's ErrReuseStale case → 500 (red).
func TestBeginPerson_AReusedHalfGoneInsideTheTransactionIsReuseInvalid(t *testing.T) {
	f := newFixture(t)
	half := f.freshHalfWithFile("sid-1")
	ops, rows := countRelayOps(t, f), f.rowCount(string(team.KindSelfRelay))
	reached := false
	f.m.store.afterApprovedInsert = func(tx *sql.Tx) error {
		reached = true
		_, err := tx.Exec(`DELETE FROM relay_fresh_half WHERE session_id = 'sid-1'`)
		return err
	}
	req := reuseBeginReq("sid-1", half.ID)
	req.Manual, req.PersonToken = true, f.mintPerson("sid-1", team.PersonCmdRelay).Token
	code, body := f.do(http.MethodPost, "/api/relay/begin", req)
	var ae team.APIError
	if err := json.Unmarshal(body, &ae); err != nil || !reached || code != http.StatusConflict || ae.Error != team.ErrReuseInvalid {
		t.Fatalf("begin: %d %s (reached the transaction: %v), want 409 reuse_invalid", code, body, reached)
	}
	if o, r := countRelayOps(t, f), f.rowCount(string(team.KindSelfRelay)); o != ops || r != rows {
		t.Fatalf("ops %d → %d, self_relay rows %d → %d, want nothing written", ops, o, rows, r)
	}
	if !f.m.validPerson("sid-1", team.PersonCmdRelay, req.PersonToken) {
		t.Fatal("the refused begin spent the token")
	}
}

// A member whose kill starts inside the approve's transaction is not relayed, not even by its person.
func TestCreateSelfRelayApproved_AMemberKilledInsideTheTransactionRollsBack(t *testing.T) {
	for _, killed := range []bool{false, true} {
		s := openTestStore(t)
		seedTeam(t, s, "team-1", "L1", 500)
		seedMember(t, s, "sp-1", "team-1", "sid-1", 600)
		op, claimed, a, err := createPersonSelfRelay(t, s, func(*team.SelfRelayPayload) {}, func(tx *sql.Tx) error {
			if !killed {
				return nil
			}
			_, err := tx.Exec(`UPDATE team_members SET state = 'killing' WHERE session_id = 'sid-1'`)
			return err
		})
		if !killed {
			if err != nil || claimed.State != team.RelayClaimed {
				t.Fatalf("active member: op %s err=%v, want claimed", claimed.State, err)
			}
			continue
		}
		if !errors.Is(err, ErrMemberRelayIsLeads) {
			t.Fatalf("err = %v, want ErrMemberRelayIsLeads", err)
		}
		assertNothingWritten(t, s, a.ID, op.ID)
		var state string
		if err := s.db.QueryRow(`SELECT state FROM team_members WHERE session_id = 'sid-1'`).Scan(&state); err != nil || state != "active" {
			t.Fatalf("member = %q err=%v, want active (rolled back)", state, err)
		}
	}
}

// A card an older daemon left open is not the person's /relay: the begin says a relay is open and changes nothing.
// Mutation gate: let a person begin approve the open card again -> 201, the card approved (red).
func TestPersonRelay_AnOldOpenCardIsRelayOpen(t *testing.T) {
	f := newFixture(t)
	card := f.seedSelfCard(beginReq("sid-1"))
	tok := f.mintPerson("sid-1", team.PersonCmdRelay)
	code, body := f.beginPerson("sid-1", tok.Token)
	if e := decodeErr(t, body); code != http.StatusConflict || e.Error != team.ErrRelayOpen || e.Op == nil || e.Op.ID != card.Op.ID {
		t.Fatalf("person begin = %d %s, want 409 %s with op %s", code, body, team.ErrRelayOpen, card.Op.ID)
	}
	if a, op := f.row(card.RequestID), f.op(card.Op.ID); a.State != team.StateOpen || op.State != team.RelayAwaitingApproval {
		t.Fatalf("card = %s, op = %s, want open / awaiting_approval", a.State, op.State)
	}
	if n := f.opCount(); n != 1 {
		t.Fatalf("%d ops, want the old one only", n)
	}
	if !f.m.validPerson("sid-1", team.PersonCmdRelay, tok.Token) {
		t.Fatal("the token was spent by a refused request")
	}
}

// Without a person token a begin writes nothing, whatever the switches say: with or without an op in progress, manual or not,
// a member's manual one included. Mutation gate: let handleRelayBegin's default case refuse only "off" -> the token
// check under createMu answers person_token_invalid instead (red).
func TestRelayBegin_WithoutAPersonTokenIsSelfRelayOffAndWritesNothing(t *testing.T) {
	for name, c := range map[string]struct {
		setup  func(*fixture)
		manual bool
		ops    int
	}{
		"no op in progress":      {func(*fixture) {}, false, 0},
		"an op in progress":      {func(f *fixture) { f.personOpened("sid-1") }, false, 1},
		"manual without a token": {func(*fixture) {}, true, 0},
		"a member's manual one":  {func(f *fixture) { f.makeMember("sid-1") }, true, 0},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t) // every switch is on
			c.setup(f)
			r := beginReq("sid-1")
			r.Manual = c.manual
			rows := func() (n int) {
				if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM approval_requests`).Scan(&n); err != nil {
					t.Fatal(err)
				}
				return n
			}
			before := rows()
			code, body := f.do(http.MethodPost, "/api/relay/begin", r)
			if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
				t.Fatalf("begin = %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
			}
			if n := f.opCount(); n != c.ops {
				t.Fatalf("%d ops, want %d", n, c.ops)
			}
			if n := rows(); n != before {
				t.Fatalf("approval rows %d -> %d", before, n)
			}
		})
	}
}
