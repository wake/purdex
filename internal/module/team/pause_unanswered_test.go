// internal/module/team/pause_unanswered_test.go — the migrations of session_pauses that stay while the table does.
package teammod

import (
	"path/filepath"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// T14. Mutation gate: skip the rebuild → the insert of a relay_unanswered row fails on the old CHECK (red); drop a column from the
// copy → the old rows lose it (red).
func TestMigratePauseCauses_RebuildsAnOldTableKeepsRows(t *testing.T) {
	s := openTestStore(t)
	for _, q := range []string{
		`DROP TABLE session_pauses`,
		`CREATE TABLE session_pauses (
			session_id      TEXT    NOT NULL,
			cause           TEXT    NOT NULL CHECK (cause IN ('quota', 'lead')),
			role            TEXT    NOT NULL CHECK (role IN ('solo', 'lead', 'member')),
			team_id         TEXT    NOT NULL DEFAULT '',
			lead_session_id TEXT    NOT NULL DEFAULT '',
			ref             TEXT    NOT NULL DEFAULT '',
			title           TEXT    NOT NULL DEFAULT '',
			on_since        INTEGER NOT NULL,
			since           INTEGER NOT NULL,
			PRIMARY KEY (session_id, cause)
		)`,
		`INSERT INTO session_pauses VALUES ('s-1', 'quota', 'lead', 't-1', 's-1', '_aaaaaa', 'one', 5, 10)`,
		`INSERT INTO session_pauses VALUES ('s-2', 'lead', 'member', 't-1', 's-1', '_bbbbbb', 'two', 5, 11)`,
	} {
		if _, err := s.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.db.Exec(`INSERT INTO session_pauses VALUES ('s-3', 'relay_unanswered', 'solo', '', '', '', '', 0, 12)`); err == nil {
		t.Fatal("the old table accepted relay_unanswered: the fixture is not an old table")
	}
	for i := 0; i < 2; i++ { // twice: the second finds the cause and does nothing
		if err := migratePauseCauses(s.db); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.Pauses()
	if err != nil || len(rows) != 2 {
		t.Fatalf("rows after the rebuild = %+v err=%v, want the two old ones", rows, err)
	}
	if rows[0] != (PauseRow{SessionID: "s-1", Cause: "quota", Role: "lead", TeamID: "t-1", LeadSessionID: "s-1", Ref: "_aaaaaa", Title: "one", OnSince: 5, Since: 10}) ||
		rows[1].SessionID != "s-2" || rows[1].Cause != "lead" || rows[1].Role != "member" || rows[1].Title != "two" {
		t.Fatalf("rows changed by the rebuild: %+v", rows)
	}
	if created, err := s.AddPause(PauseRow{SessionID: "s-3", Cause: team.PauseCauseUnanswered, Role: team.PauseRoleSolo, Since: 12}); err != nil || !created {
		t.Fatalf("a relay_unanswered row after the rebuild: created=%v err=%v", created, err)
	}
	if _, err := s.db.Exec(`INSERT INTO session_pauses VALUES ('s-4', 'bogus', 'solo', '', '', '', '', 0, 12)`); err == nil {
		t.Fatal("the rebuilt table accepts any cause: the CHECK is gone")
	}
}

// codex R1 P1: the earliest session_pauses (no ref, no title, the two-cause CHECK) opens: ref/title are added before the rebuild
// copies them. Mutation gate: run the rebuild first → OpenStore fails on the missing columns (red).
func TestOpenStore_TheEarliestPauseSchemaOpensAndKeepsItsRows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "team.db")
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`DROP TABLE session_pauses`,
		`CREATE TABLE session_pauses (
			session_id      TEXT    NOT NULL,
			cause           TEXT    NOT NULL CHECK (cause IN ('quota', 'lead')),
			role            TEXT    NOT NULL CHECK (role IN ('solo', 'lead', 'member')),
			team_id         TEXT    NOT NULL DEFAULT '',
			lead_session_id TEXT    NOT NULL DEFAULT '',
			on_since        INTEGER NOT NULL,
			since           INTEGER NOT NULL,
			PRIMARY KEY (session_id, cause)
		)`,
		`INSERT INTO session_pauses VALUES ('s-1', 'quota', 'solo', '', '', 5, 10)`,
	} {
		if _, err := s.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	s, err = OpenStore(path)
	if err != nil {
		t.Fatalf("open an old team.db: %v", err)
	}
	defer s.Close()
	rows, err := s.Pauses()
	if err != nil || len(rows) != 1 || rows[0].SessionID != "s-1" || rows[0].Cause != "quota" || rows[0].Since != 10 {
		t.Fatalf("rows = %+v err=%v, want the old one kept", rows, err)
	}
	if created, err := s.AddPause(PauseRow{SessionID: "s-2", Cause: team.PauseCauseUnanswered, Role: team.PauseRoleSolo, Since: 11}); err != nil || !created {
		t.Fatalf("relay_unanswered after the upgrade: created=%v err=%v", created, err)
	}
}
