// internal/module/team/pause_retired_test.go — what the retired unattended quota pause (auto-relay retirement, phase 6) no longer
// does. Tests that need a leftover pause row create the old tables themselves, so removing the store code does not touch them.
package teammod

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	peersmod "github.com/wake/purdex/internal/module/peers"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

// The two routes are gone: a mux with no such pattern answers 404, whatever the session id.
func TestPauseRetired_TheRoutesAreGone(t *testing.T) {
	f := newFixture(t)
	for _, r := range []struct{ method, path string }{
		{http.MethodGet, "/api/team/paused"},
		{http.MethodPost, "/api/team/paused/sid-1/release"},
	} {
		if code, body := f.do(r.method, r.path, map[string]any{"client": map[string]string{"kind": "app", "label": "t"}}); code != http.StatusNotFound {
			t.Fatalf("%s %s = %d %s, want 404", r.method, r.path, code, body)
		}
	}
}

// The module no longer registers a gate for peers, so a leftover pause row cannot hold a message (peers answers "not paused" with no gate).
func TestPauseRetired_NoGateIsRegisteredForPeers(t *testing.T) {
	f := newFixture(t)
	if svc, ok := f.core.Registry.Get("peers.pause-gate"); ok { // the key the peers module no longer defines
		t.Fatalf("the team module registered a pause gate: %T", svc)
	}
}

// retiredPauseTable makes sure session_pauses exists (a database that came from an old backup has it; a new one will not), so the
// assertion below is the same before and after the table's own code is gone.
func retiredPauseTable(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS session_pauses (
		session_id TEXT NOT NULL, cause TEXT NOT NULL, role TEXT NOT NULL, team_id TEXT NOT NULL DEFAULT '', lead_session_id TEXT NOT NULL DEFAULT '',
		ref TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', on_since INTEGER NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (session_id, cause))`); err != nil {
		t.Fatal(err)
	}
}

// retiredFinalCard opens a self_relay card at 91 % and runs the clock past its deadline with one sweep.
func (f *fixture) retiredFinalCard(sid string) team.RelayBeginResponse {
	f.t.Helper()
	r := beginReq(sid)
	r.UsedPercentage = 91
	code, body := f.do(http.MethodPost, "/api/relay/begin", r)
	if code != http.StatusCreated {
		f.t.Fatalf("begin %s: %d %s", sid, code, body)
	}
	var out team.RelayBeginResponse
	if err := json.Unmarshal(body, &out); err != nil {
		f.t.Fatal(err)
	}
	f.events()
	f.clock.Add(team.SelfRelayDeadlineS*1000 + 1)
	f.m.tick()
	return out
}

// A last-ask card at its deadline is an ordinary timeout: no session is stopped for it.
func TestPauseRetired_AFinalCardPastItsDeadlineJustTimesOut(t *testing.T) {
	f := newFixture(t)
	retiredPauseTable(t, f.m.store)
	card := f.retiredFinalCard("sid-1")
	if a, ok, err := f.m.store.Get(card.RequestID); err != nil || !ok || a.State != team.StateTimeout {
		t.Fatalf("card = %+v ok=%v err=%v, want timeout", a, ok, err)
	}
	if op := f.op(card.Op.ID); op.State != team.RelayCancelled || op.Reason != "timeout" {
		t.Fatalf("op = %s %q, want cancelled timeout", op.State, op.Reason)
	}
	var n int
	if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM session_pauses`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("session_pauses has %d rows, err=%v, want none", n, err)
	}
}

// The hello answer has no `waiting` key at all (read from the raw bytes, not through the type).
func TestPauseRetired_HelloHasNoWaitingKey(t *testing.T) {
	f := newFixture(t)
	f.retiredFinalCard("sid-1")
	code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: "sid-1", ModVersion: "1", Agent: "cc"})
	if code != http.StatusOK {
		t.Fatalf("hello: %d %s", code, body)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	if v, ok := raw["waiting"]; ok {
		t.Fatalf("hello carries waiting: %s", v)
	}
}

// A database from before the unanswered pause went away still has the unanswered_at columns, one open card and one open ask with them
// set: it opens, the rows read as they are and close.
func TestPauseRetired_AnOldDatabaseWithUnansweredAtOpensAndTheRowsClose(t *testing.T) {
	path := filepath.Join(t.TempDir(), "team.db")
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, tbl := range []string{"approval_requests", "relay_asks"} {
		// the column exists already while the store still adds it; the error then is the duplicate and is fine
		_, _ = s.db.Exec(`ALTER TABLE ` + tbl + ` ADD COLUMN unanswered_at INTEGER NOT NULL DEFAULT 0`)
	}
	a := team.Approval{ID: "a-1", Kind: team.KindSelfRelay, HostID: "h", Origin: team.Origin{SessionID: "sid-1"}, Payload: []byte(`{}`), State: team.StateOpen, CreatedAt: 1, DeadlineAt: 2, LeaseUntil: 3}
	if _, _, _, err := s.Create(a, "hash"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE approval_requests SET unanswered_at = 7, deadline_at = 9 WHERE id = 'a-1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at, unanswered_at)
		VALUES ('k-1', 't', 'op', 'sid-m', 91, 1, 'open', 1, 2, 7)`); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s, err = OpenStore(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()
	if got, ok, err := s.Get("a-1"); err != nil || !ok || got.State != team.StateOpen || got.DeadlineAt != 9 {
		t.Fatalf("card = %+v ok=%v err=%v, want it read as it is", got, ok, err)
	}
	if got, won, err := s.CloseIfOpen("a-1", Close{State: team.StateTimeout, DecidedAt: 100}); err != nil || !won || got.State != team.StateTimeout {
		t.Fatalf("close: %+v won=%v err=%v", got, won, err)
	}
	if n, err := s.CloseAllRelayAsks(100); err != nil || n != 1 {
		t.Fatalf("close asks: n=%d err=%v", n, err)
	}
}

// pausesWritten counts the session_pauses rows (the table is made first when a new database does not have it).
func pausesWritten(t *testing.T, f *fixture) int {
	t.Helper()
	retiredPauseTable(t, f.m.store)
	var n int
	if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM session_pauses`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// An exhausted relay quota while unattended is the card that waits for a person, not a pause: no 409, no session_pauses row. A lead's
// relay of a member with the pool at 0 is the same. (No disablePauseEntry: nothing is left to close.)
// Mutation gate: approve the card at once instead of opening it → red.
func TestPauseRetired_AnExhaustedQuotaOpensACardNotAPause(t *testing.T) {
	t.Run("self relay", func(t *testing.T) {
		f := newFixture(t)
		f.quotaWorld()
		f.origins.show(team.Origin{SessionID: "sid-1", Ref: "_abc123", Title: "boss", Address: "self/boss", PID: 10})
		code, body := f.beginRaw("sid-1")
		if code != http.StatusCreated {
			t.Fatalf("begin = %d %s, want 201 (a card), not 409 paused_no_quota", code, body)
		}
		var resp team.RelayBeginResponse
		if err := json.Unmarshal(body, &resp); err != nil {
			t.Fatal(err)
		}
		if a := f.row(resp.RequestID); a.State != team.StateOpen || f.op(resp.Op.ID).State != team.RelayAwaitingApproval {
			t.Fatalf("card %s, op %s, want a card open for a person", a.State, f.op(resp.Op.ID).State)
		}
		if n := pausesWritten(t, f); n != 0 {
			t.Fatalf("session_pauses has %d rows, want none", n)
		}
	})
	t.Run("a lead's relay of a member, pool 0", func(t *testing.T) {
		f := gateFixture(t, true, true, 0)
		f.streamOf()
		code, op, ae := f.createRelay(rid(500), "/tmp/10.sock", "_mem001")
		if code != http.StatusCreated || op.State != team.RelayAwaitingApproval || ae.Error != "" {
			t.Fatalf("relay: %d %+v %+v, want the card that waits", code, op, ae)
		}
		if f.rowCount("member_relay") != 1 || f.poolLeft("sid-1") != 0 {
			t.Fatalf("cards %d, pool %d, want 1 card and the pool untouched", f.rowCount("member_relay"), f.poolLeft("sid-1"))
		}
		if n := pausesWritten(t, f); n != 0 {
			t.Fatalf("session_pauses has %d rows, want none", n)
		}
	})
}

// A begin that names a reask_id is an ordinary begin: the id is not looked up, not spent, and the card does not carry it. With the real
// hostconfig (the pin), a begin without a person token is refused self_relay_off, the id changes nothing.
// Mutation gate: honour a valid release token again → the payload has reask (red).
func TestPauseRetired_AReaskIdIsIgnored(t *testing.T) {
	const token = "7c1f0c52-6f35-4a39-9f39-0a5b3f6f2d11"
	f := newFixture(t)
	if _, err := f.m.store.db.Exec(`CREATE TABLE IF NOT EXISTS pause_release_tokens (token TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.store.db.Exec(`INSERT INTO pause_release_tokens (token, session_id, created_at) VALUES (?, 'sid-1', ?)`, token, f.clock.Load()); err != nil {
		t.Fatal(err)
	}
	r := beginReq("sid-1")
	r.ReaskID = token
	code, body := f.do(http.MethodPost, "/api/relay/begin", r)
	if code != http.StatusCreated {
		t.Fatalf("begin: %d %s", code, body)
	}
	var resp team.RelayBeginResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatal(err)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(f.row(resp.RequestID).Payload, &raw); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"reask", "reask_id"} {
		if v, ok := raw[k]; ok && string(v) != "false" && string(v) != `""` {
			t.Fatalf("the card payload carries %s = %s", k, v)
		}
	}
	var left int
	if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM pause_release_tokens`).Scan(&left); err != nil || left != 1 {
		t.Fatalf("tokens left = %d err=%v, want the token untouched", left, err)
	}

	g := newFixture(t)
	retiredHostConfig(t, g)
	r = beginReq("sid-1")
	r.ReaskID = token
	code, body = g.do(http.MethodPost, "/api/relay/begin", r)
	if code != http.StatusConflict || decodeErr(t, body).Error != team.ErrSelfRelayOff {
		t.Fatalf("real hostconfig: %d %s, want 409 %s", code, body, team.ErrSelfRelayOff)
	}
}

// A re-ask card left over from before the pause was retired (payload reask, opened with a release token) stays a person's: when the
// boot's "auto relay retired" step could not cancel it, the unattended sweep (boot, tick and switch-on all use autoApprovableRow)
// must not approve it, while an ordinary self_relay card is approved as always (codex 6a-3 A-1). Mutation gate: drop the reask
// exclusion → the re-ask card is approved (red).
func TestPauseRetired_ALeftoverReaskCardIsNeverAutoApproved(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reask bool
		want  team.State
	}{{"an ordinary card is approved", false, team.StateApproved}, {"a re-ask card stays open", true, team.StateOpen}} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			card := f.finalCard("sid-1", 75) // unattended off: a card open for a person
			if tc.reask {
				if _, err := f.m.store.db.Exec(`UPDATE approval_requests SET payload_json = json_set(payload_json, '$.reask', json('true'), '$.reask_id', '0b6f0c1e-8d3a-4c3e-9f1a-6b2d7e4a5c90') WHERE id = ?`, card.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			f.unatt.set(true)
			f.sweep()
			if got := f.row(card.RequestID).State; got != tc.want {
				t.Fatalf("card after the unattended sweep = %s, want %s", got, tc.want)
			}
		})
	}
}

// seedRetiredPause writes one leftover session_pauses row by SQL (a database from an old backup has them) and returns a dump of the
// table, so a test can see that nothing touched it.
func seedRetiredPause(t *testing.T, f *fixture, sid string) func() string {
	t.Helper()
	retiredPauseTable(t, f.m.store)
	if _, err := f.m.store.db.Exec(`INSERT INTO session_pauses (session_id, cause, role, on_since, since) VALUES (?, 'quota', 'solo', 0, 1)`, sid); err != nil {
		t.Fatal(err)
	}
	return func() string {
		t.Helper()
		rows, err := f.m.store.db.Query(`SELECT session_id, cause, role, team_id, lead_session_id, ref, title, on_since, since FROM session_pauses ORDER BY session_id, cause`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var a, b, c, d, e, g, h string
			var i, j int64
			if err := rows.Scan(&a, &b, &c, &d, &e, &g, &h, &i, &j); err != nil {
				t.Fatal(err)
			}
			out = append(out, fmt.Sprint(a, b, c, d, e, g, h, i, j))
		}
		return strings.Join(out, "|")
	}
}

// A person's own /relay no longer ends pauses: it answers as before (201, op claimed, announced closed only) and the leftover row stays.
// Mutation gate: make beginPerson skip announceClosed -> the closed count is 0 (red).
func TestPauseRetired_APersonRelayLeavesALeftoverPauseAlone(t *testing.T) {
	f := newFixture(t)
	dump := seedRetiredPause(t, f, "sid-1")
	before := dump()
	f.events()
	out := f.personOpened("sid-1")
	f.approvedByPerson(out)
	if got := f.countOps("closed"); got != 1 {
		t.Fatalf("%d closed broadcast(s), want 1", got)
	}
	if after := dump(); after != before {
		t.Fatalf("the pause row changed: %q -> %q", before, after)
	}
}

// Over an open card the person's /relay approves it as before, and the leftover row stays.
func TestPauseRetired_APersonRelayOverACardLeavesALeftoverPauseAlone(t *testing.T) {
	f := newFixture(t)
	dump := seedRetiredPause(t, f, "sid-1")
	before := dump()
	card := f.manualOpened("sid-1")
	f.events()
	out := f.personOpened("sid-1")
	if out.RequestID != card.RequestID {
		t.Fatalf("a second request was opened: %+v vs %+v", out, card)
	}
	f.approvedByPerson(out)
	if got := f.countOps("closed"); got != 1 {
		t.Fatalf("%d closed broadcast(s), want 1", got)
	}
	if after := dump(); after != before {
		t.Fatalf("the pause row changed: %q -> %q", before, after)
	}
}

// The boot's steps no longer end pauses: it succeeds and the leftover row is still there.
func TestPauseRetired_TheBootLeavesALeftoverPauseAlone(t *testing.T) {
	f := newFixture(t)
	dump := seedRetiredPause(t, f, "sid-1")
	before := dump()
	if err := f.m.bootReconcile(); err != nil {
		t.Fatal(err)
	}
	if after := dump(); after != before {
		t.Fatalf("the pause row changed: %q -> %q", before, after)
	}
}

// The roster has no `paused` key (read from the raw bytes, not through the type), even with a leftover row.
func TestPauseRetired_TheRosterHasNoPausedKey(t *testing.T) {
	f := newFixture(t)
	f.memberTeam("5")
	seedRetiredPause(t, f, "sid-m1")
	r, err := f.m.buildRoster()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"sid-m1"`) {
		t.Fatalf("fixture: the roster has no member: %s", raw)
	}
	if strings.Contains(string(raw), `"paused"`) {
		t.Fatalf("the roster carries paused: %s", raw)
	}
}

var retiredPauseTables = []string{"session_pauses", "pause_outbox", "pause_bounces", "pause_release_tokens"}

// A new team.db has none of the four pause tables (D10): nothing creates them any more.
func TestPauseRetired_ANewDatabaseHasNoPauseTables(t *testing.T) {
	s, err := OpenStore(filepath.Join(t.TempDir(), "team.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, name := range retiredPauseTables {
		var n int
		if err := s.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE name = ?`, name).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 0 {
			t.Errorf("table %s exists in a new database", name)
		}
	}
}

// A database written with the earliest version of the four tables opens, and nothing is migrated, rebuilt or dropped: the
// rows and the column lists are as they were.
func TestPauseRetired_AnOldDatabaseKeepsItsPauseTablesAsTheyWere(t *testing.T) {
	path := filepath.Join(t.TempDir(), "team.db")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`CREATE TABLE session_pauses (session_id TEXT NOT NULL, cause TEXT NOT NULL CHECK (cause IN ('quota', 'lead')), role TEXT NOT NULL CHECK (role IN ('solo', 'lead', 'member')),
			team_id TEXT NOT NULL DEFAULT '', lead_session_id TEXT NOT NULL DEFAULT '', on_since INTEGER NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (session_id, cause))`,
		`CREATE TABLE pause_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', reask_id TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE pause_bounces (session_id TEXT NOT NULL, from_addr TEXT NOT NULL, text_hash TEXT NOT NULL, at INTEGER NOT NULL, first_line TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (session_id, from_addr, text_hash))`,
		`CREATE TABLE pause_release_tokens (token TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
		`INSERT INTO session_pauses VALUES ('sid-1', 'quota', 'solo', '', '', 5, 6)`,
		`INSERT INTO pause_outbox (session_id, kind, text, created_at, attempts) VALUES ('sid-1', 'flow', 'hi', 7, 2)`,
		`INSERT INTO pause_bounces VALUES ('sid-1', 'h/x', 'hash', 8, 'line')`,
		`INSERT INTO pause_release_tokens VALUES ('tok', 'sid-1', 9)`,
	} {
		if _, err := raw.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	dump := func(db *sql.DB) string {
		var out []string
		for _, name := range retiredPauseTables {
			var def string
			if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = ?`, name).Scan(&def); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			rows, err := db.Query(`SELECT * FROM ` + name)
			if err != nil {
				t.Fatal(err)
			}
			cols, _ := rows.Columns()
			out = append(out, def, strings.Join(cols, ","))
			for rows.Next() {
				vals := make([]any, len(cols))
				ptrs := make([]any, len(cols))
				for i := range vals {
					ptrs[i] = &vals[i]
				}
				if err := rows.Scan(ptrs...); err != nil {
					t.Fatal(err)
				}
				out = append(out, fmt.Sprint(vals...))
			}
			rows.Close()
		}
		return strings.Join(out, "\n")
	}
	before := dump(raw)
	raw.Close()
	s, err := OpenStore(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()
	if after := dump(s.db); after != before {
		t.Fatalf("pause tables changed on open:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

// The cross-host lead notices are gone: the member host refuses both kinds like any unknown kind, and stores nothing for them (no
// remote_notices row, no command log row), so a lead host of an older version is simply told 400.
func TestPauseRetired_TheRouteRefusesTheLeadNotices(t *testing.T) {
	f := newFixture(t)
	f.setLeadHost(true)
	f.origins.show(team.Origin{SessionID: "sid-t", Ref: "_tgt001", PID: 42, ProcStart: "ps2", Cwd: "/w"})
	if code, body := f.postCmd(leadPrincipal(), wireAdopt(cmdUUID1, cmdUUID1, "sid-t")); code != http.StatusOK {
		t.Fatalf("adopt: %d %s", code, body)
	}
	logBefore := logCount(t, f)
	for i, kind := range []string{"team.lead_paused", "team.lead_resumed"} {
		c := relCmd([]string{cmdUUID2, cmdUUID3}[i], kind, "")
		c.ToHostID = "h:1"
		code, body := f.postCmd(leadPrincipal(), c)
		if code != http.StatusBadRequest || errCode(t, body) != team.ErrCommandUnsupportedKind {
			t.Fatalf("%s: %d %s, want 400 unsupported_kind", kind, code, body)
		}
	}
	n, err := f.m.store.RemoteNotices(cmdUUID1)
	if err != nil || len(n) != 1 || n[0].Kind != noticeAdopted {
		t.Fatalf("notices = %+v, %v; want only the adopted one", n, err)
	}
	if got := logCount(t, f); got != logBefore {
		t.Fatalf("command log %d -> %d: a refused kind was stored", logBefore, got)
	}
}

// A team.lead_paused left in this host's own queue (an old backup, or sent just before the upgrade) is sent like any command; the
// member host answers 400 unsupported_kind, the pump settles it and the command behind it still goes out.
// The capabilities here still list the kind (a cache up to 30 s old): the entry must not be held as "announced but refused".
func TestPauseRetired_ALeftoverLeadNoticeIsSettledAndTheQueueGoesOn(t *testing.T) {
	f, fc := remoteFixture(t)
	fc.caps["hostM"] = ipeers.TeamCaps{Kinds: append(append([]string{}, allKinds...), "team.lead_paused"), AllowTeam: true}
	fc.script = func(host string, body map[string]any) peersmod.CallResult {
		if body["kind"] == "team.lead_paused" {
			return peersmod.CallResult{Class: peersmod.ClassRefused, Status: 400, Code: team.ErrCommandUnsupportedKind}
		}
		return peersmod.CallResult{Class: peersmod.ClassDone, Body: json.RawMessage(fmt.Sprintf(`{"id":%q,"host_id":%q,"outcome":{"state":"ok"}}`, body["id"], host))}
	}
	f.remoteRow("abc12", "hostM", "mk1", rowActive)
	f.enqueue(f.cmd("c1", "team.lead_paused", "hostM", ""))
	f.enqueue(f.cmd("c2", CmdRelease, "hostM", "mk1"))
	f.m.sweepWG.Add(1)
	go f.m.cmdPump.run()
	f.m.kickCommands()
	waitFor(t, func() bool { return f.cmdState("c2").State == cmdDone })
	c1 := f.cmdState("c1")
	var o map[string]string
	_ = json.Unmarshal(c1.Outcome, &o)
	if c1.State != cmdDone || o["refused"] != team.ErrCommandUnsupportedKind {
		t.Fatalf("the leftover is %s %s, want done with the refusal as its outcome", c1.State, c1.Outcome)
	}
}
