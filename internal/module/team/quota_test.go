package teammod

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// The chain roots the unattended view lists. The relay quota is retired (phase 7): its numbers are always 0.

func lineage(t *testing.T, s *Store, sid, pred string) {
	t.Helper()
	if _, err := s.db.Exec(`INSERT INTO session_lineage (session_id, predecessor_session_id, predecessor_ref, op_id, at) VALUES (?, ?, '_old000', 'op', 1)`, sid, pred); err != nil {
		t.Fatal(err)
	}
}

func ip(n int) *int { return &n }

func ptr[T any](v T) *T { return &v }

// The roster's batch read: one read of the lineage however deep the chains are. Mutation gate: stop at a fixed depth → red.
func TestRootsOf_WalksEveryChainToItsRoot(t *testing.T) {
	s := openTestStore(t)
	for i := 1; i <= 300; i++ {
		lineage(t, s, fmt.Sprintf("a%d", i), fmt.Sprintf("a%d", i-1))
	}
	lineage(t, s, "b1", "b0")
	roots, err := s.RootsOf([]string{"a300", "a0", "a20", "b1", "b0", "lone", "a300", ""})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"a300": "a0", "a0": "a0", "a20": "a0", "b1": "b0", "b0": "b0", "lone": "lone"}
	if len(roots) != len(want) {
		t.Fatalf("roots = %v, want %v", roots, want)
	}
	for sid, r := range want {
		if roots[sid] != r {
			t.Errorf("root of %s = %q, want %q", sid, roots[sid], r)
		}
	}
	// a looping chain is left out and reported, the others still read
	if _, err := s.db.Exec(`INSERT INTO session_lineage (session_id, predecessor_session_id, predecessor_ref, op_id, at) VALUES ('a0', 'a300', '_x', 'opx', 1)`); err != nil {
		t.Fatal(err)
	}
	r2, err := s.RootsOf([]string{"a20", "lone"})
	if !errors.Is(err, ErrLineageCycle) || len(r2) != 1 || r2["lone"] != "lone" {
		t.Fatalf("cycle: %v %v", r2, err)
	}
}

func TestUnattendedView_ListsLiveSessionsWithTheirChainRoots(t *testing.T) {
	f := newFixture(t)
	f.approveLead(uid(1))
	lineage(t, f.m.store, "sid-2", "sid-9") // sid-2's chain root is sid-9
	_, v, raw := f.getUnattended("")
	if len(v.Quotas) != 2 {
		t.Fatalf("quotas = %+v (%s), want the two live fixture sessions", v.Quotas, raw)
	}
	by := map[string]team.SessionQuota{}
	for _, q := range v.Quotas {
		by[q.SessionID] = q
	}
	if q := by["sid-1"]; !q.IsLead || q.RootSessionID != "sid-1" || q.RelayQuota != (team.RelayQuota{}) {
		t.Errorf("sid-1 = %+v, want the lead, own root, 0/0", q)
	}
	if q := by["sid-2"]; q.IsLead || q.RootSessionID != "sid-9" || q.RelayQuota != (team.RelayQuota{}) {
		t.Errorf("sid-2 = %+v, want a plain session of chain sid-9 with 0/0", q)
	}
	f.origins.setReadErr(true) // a registry that cannot be read: the page stays, the quotas are absent
	if code, v2, _ := f.getUnattended(""); code != http.StatusOK || v2.Quotas != nil {
		t.Errorf("registry unreadable: %d quotas=%+v, want 200 and none", code, v2.Quotas)
	}
}

// The list says whether it could be read: null when it could not (the client keeps what it had), [] when it was read
// and there is nothing, never absent. Mutation gate: omitempty back on quotas → red.
func TestUnattendedView_QuotasNullWhenUnreadableEmptyWhenNone(t *testing.T) {
	f := newFixture(t)
	f.origins.hide("sid-1")
	f.origins.hide("sid-2")
	_, raw := f.do(http.MethodGet, UnattendedRoute, nil)
	if !strings.Contains(string(raw), `"quotas":[]`) {
		t.Fatalf("read, none live: %s, want \"quotas\":[]", raw)
	}
	f.origins.setReadErr(true)
	_, raw = f.do(http.MethodGet, UnattendedRoute, nil)
	if !strings.Contains(string(raw), `"quotas":null`) {
		t.Fatalf("unreadable: %s, want \"quotas\":null", raw)
	}
}

// A lineage read that fails in the store is null too, not an empty or partial list. Mutation gate: continue past the
// error → red.
func TestUnattendedView_QuotasNullWhenTheStoreCannotBeRead(t *testing.T) {
	f := newFixture(t)
	if _, err := f.m.store.db.Exec(`DROP TABLE session_lineage`); err != nil {
		t.Fatal(err)
	}
	_, raw := f.do(http.MethodGet, UnattendedRoute, nil)
	if !strings.Contains(string(raw), `"quotas":null`) {
		t.Fatalf("store unreadable: %s, want \"quotas\":null", raw)
	}
	// a looping chain in one session: the same
	f2 := newFixture(t)
	lineage(t, f2.m.store, "sid-2", "sid-9")
	if _, err := f2.m.store.db.Exec(`INSERT INTO session_lineage (session_id, predecessor_session_id, predecessor_ref, op_id, at) VALUES ('sid-9', 'sid-2', '_x', 'opx', 1)`); err != nil {
		t.Fatal(err)
	}
	_, raw = f2.do(http.MethodGet, UnattendedRoute, nil)
	if !strings.Contains(string(raw), `"quotas":null`) {
		t.Fatalf("looping chain: %s, want \"quotas\":null", raw)
	}
}

// The PUT of the switch answers quotas the same way the GET does: null when unreadable.
func TestUnattendedPut_QuotasNullWhenTheStoreCannotBeRead(t *testing.T) {
	f := newFixture(t)
	if _, err := f.m.store.db.Exec(`DROP TABLE session_lineage`); err != nil {
		t.Fatal(err)
	}
	code, raw := f.do(http.MethodPut, UnattendedRoute, team.UnattendedPutRequest{On: ptr(true), Client: team.Client{Kind: "app", Label: "Purdex.app @ air26"}})
	if code != http.StatusOK || !strings.Contains(string(raw), `"quotas":null`) {
		t.Fatalf("PUT = %d %s, want 200 with \"quotas\":null", code, raw)
	}
}

// Phase 7 D3: the roster and GET /api/team no longer carry the relay-quota numbers: no relay_quota on a roster lead or
// member, no relay_quota on a team view member, no lead_relay_quota on the view. Mutation gate: fill any of them again → red.
func TestTeamAndRoster_CarryNoRelayQuotaKeys(t *testing.T) {
	f := newFixture(t)
	f.approveLead(uid(1))
	f.makeMemberOfLead("sid-2")
	for _, route := range []string{RosterRoute, "/api/team?origin_inbox=%2Ftmp%2F10.sock"} {
		code, body := f.do(http.MethodGet, route, nil)
		if code != http.StatusOK || !strings.Contains(string(body), "sid-2") {
			t.Fatalf("GET %s = %d %s, want 200 with the member", route, code, body)
		}
		if strings.Contains(string(body), "relay_quota") {
			t.Errorf("GET %s still carries a relay_quota key: %s", route, body)
		}
	}
}

// ---- Phase 7 (7-3a-2): the relay_quotas table is retired. A new database has none; an old one keeps it untouched. ----

// legacyQuotaSchema is the relay_quotas statement of the daemon before phase 7 (copied from origin/main's relaySchema).
const legacyQuotaSchema = `CREATE TABLE IF NOT EXISTS relay_quotas (
	root_session_id  TEXT PRIMARY KEY,
	self_left        INTEGER NOT NULL DEFAULT 0,
	member_pool_left INTEGER NOT NULL DEFAULT 0,
	updated_at       INTEGER NOT NULL,
	updated_by       TEXT    NOT NULL DEFAULT '',
	rev              INTEGER NOT NULL DEFAULT 0
)`

func hasTable(t *testing.T, s *Store, name string) bool {
	t.Helper()
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, name).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

// Mutation gate: put the CREATE TABLE back into relaySchema → red.
func TestOpenStore_ANewDatabaseHasNoRelayQuotasTable(t *testing.T) {
	s, err := OpenStore(t.TempDir() + "/team.db")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if hasTable(t, s, "relay_quotas") {
		t.Fatal("a new team.db has a relay_quotas table")
	}
}

// An old database's table and rows are left exactly as they are: no DROP, and no lifting of rev 0 to 1 (the retired
// migration). Its roots are still read from the lineage. Mutation gate: bring migrateRelayQuotaRev back → red.
func TestOpenStore_AnOldRelayQuotasTableAndItsRowsAreLeftUntouched(t *testing.T) {
	path := t.TempDir() + "/team.db"
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{legacyQuotaSchema,
		`INSERT OR REPLACE INTO relay_quotas VALUES ('a', 3, 1, 5, 'app', 0)`, // rev 0: what an older daemon inserts after a rollback
		`INSERT OR REPLACE INTO relay_quotas VALUES ('z', 0, 2, 9, 'app', 5)`} {
		if _, err := s.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	lineage(t, s, "b", "a")
	_ = s.Close()
	if s, err = OpenStore(path); err != nil {
		t.Fatalf("an old database does not open: %v", err)
	}
	defer s.Close()
	got := map[string][5]int64{}
	rows, err := s.db.Query(`SELECT root_session_id, self_left, member_pool_left, updated_at, rev FROM relay_quotas`)
	if err != nil {
		t.Fatalf("the old table is gone: %v", err)
	}
	for rows.Next() {
		var r string
		var v [5]int64
		if err := rows.Scan(&r, &v[0], &v[1], &v[2], &v[3]); err != nil {
			t.Fatal(err)
		}
		got[r] = v
	}
	rows.Close()
	if len(got) != 2 || got["a"] != [5]int64{3, 1, 5, 0, 0} || got["z"] != [5]int64{0, 2, 9, 5, 0} {
		t.Fatalf("rows = %v, want both exactly as written (a rev 0, z rev 5)", got)
	}
	roots, err := s.RootsOf([]string{"b", "a", "lone"})
	if err != nil || roots["b"] != "a" || roots["a"] != "a" || roots["lone"] != "lone" {
		t.Fatalf("roots = %v (%v), want b→a, a→a, lone→lone", roots, err)
	}
}

// With stored non-zero numbers, every row of GET /api/team/unattended still shows 0/0/0 and the right root.
// Mutation gate: read relay_quotas again → red.
func TestUnattendedView_QuotasAreZeroEvenWithStoredNumbers(t *testing.T) {
	f := newFixture(t)
	f.approveLead(uid(1))
	lineage(t, f.m.store, "sid-2", "sid-9")
	for _, q := range []string{legacyQuotaSchema, `INSERT OR REPLACE INTO relay_quotas VALUES ('sid-9', 4, 2, 1, 'app', 3)`,
		`INSERT OR REPLACE INTO relay_quotas VALUES ('sid-1', 6, 6, 1, 'app', 1)`} {
		if _, err := f.m.store.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	_, v, raw := f.getUnattended("")
	if len(v.Quotas) != 2 {
		t.Fatalf("quotas = %s, want the two live fixture sessions", raw)
	}
	for _, q := range v.Quotas {
		if q.SelfLeft != 0 || q.MemberPoolLeft != 0 || q.Rev != 0 {
			t.Errorf("%s shows %d/%d/%d, want 0/0/0", q.SessionID, q.SelfLeft, q.MemberPoolLeft, q.Rev)
		}
		if want := map[string]string{"sid-1": "sid-1", "sid-2": "sid-9"}[q.SessionID]; q.RootSessionID != want {
			t.Errorf("%s root = %s, want %s", q.SessionID, q.RootSessionID, want)
		}
	}
}
