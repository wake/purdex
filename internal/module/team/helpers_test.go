// internal/module/team/helpers_test.go — test helpers that tests outside the pause files use (moved verbatim out of pause_enter_test.go,
// pause_resume_test.go and pause_release_test.go, so removing those files does not break the others).
package teammod

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/wake/purdex/internal/team"
)

func (f *fixture) beginRaw(sid string) (int, []byte) {
	f.t.Helper()
	return f.do(http.MethodPost, "/api/relay/begin", beginReq(sid))
}

func (f *fixture) opCount() int {
	f.t.Helper()
	var n int
	if err := f.m.store.db.QueryRow(`SELECT COUNT(*) FROM relay_ops`).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

// modHello makes sid's mod say hello at ver (the session must be in the registry).
func (f *fixture) modHello(sid, ver string) {
	f.t.Helper()
	if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: sid, ModVersion: ver, Agent: "cc"}); code != http.StatusOK {
		f.t.Fatalf("hello %s: %d %s", sid, code, body)
	}
}

// finalCard opens a self-relay card of sid at pct (from the old unanswered-pause tests; boot_retired_test and relay_half_test still use it).
func (f *fixture) finalCard(sid string, pct float64) team.RelayBeginResponse {
	f.t.Helper()
	r := beginReq(sid)
	r.UsedPercentage = pct
	code, body := f.do(http.MethodPost, "/api/relay/begin", r)
	if code != http.StatusCreated {
		f.t.Fatalf("begin %s at %.0f%%: %d %s", sid, pct, code, body)
	}
	var out team.RelayBeginResponse
	if err := json.Unmarshal(body, &out); err != nil {
		f.t.Fatal(err)
	}
	return out
}

func (f *fixture) row(id string) team.Approval {
	f.t.Helper()
	a, ok, err := f.m.store.Get(id)
	if err != nil || !ok {
		f.t.Fatalf("row %s: ok=%v err=%v", id, ok, err)
	}
	return a
}

// legacyQuota is a relay_quotas row of an OLDER database (the table is not created any more): the numbers nothing reads
// or writes now. selfLeft / poolLeft read the row back, 0 when there is none, so a test can prove a flow left it alone.
// sid is the chain root (the fixtures here have no lineage).
func (f *fixture) legacyQuota(sid, column string, n int) {
	f.t.Helper()
	if _, err := f.m.store.db.Exec(legacyQuotaSchema); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_quotas (root_session_id, `+column+`, updated_at, updated_by, rev) VALUES (?, ?, ?, 'app', 1)
		ON CONFLICT(root_session_id) DO UPDATE SET `+column+` = excluded.`+column, sid, n, f.clock.Load()); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) legacyQuotaOf(sid, column string) int {
	f.t.Helper()
	var n int
	err := f.m.store.db.QueryRow(`SELECT `+column+` FROM relay_quotas WHERE root_session_id = ?`, sid).Scan(&n)
	if err != nil && !strings.Contains(err.Error(), "no such table") && !errors.Is(err, sql.ErrNoRows) {
		f.t.Fatal(err)
	}
	return n
}

func (f *fixture) selfLeft(sid string) int { f.t.Helper(); return f.legacyQuotaOf(sid, "self_left") }

func (f *fixture) setQuota(sid string, self int) { f.t.Helper(); f.legacyQuota(sid, "self_left", self) }

func (f *fixture) rowState(id string) team.State {
	f.t.Helper()
	a, ok, err := f.m.store.Get(id)
	if err != nil || !ok {
		f.t.Fatalf("get %s: %v %v", id, ok, err)
	}
	return a.State
}

// legacyQuotaRow seeds the stored 0/0 row (updated_at 7, rev 3) of sid-1 that TestPersonRelay_* prove a manual relay leaves be.
func (f *fixture) legacyQuotaRow() {
	f.t.Helper()
	for _, q := range []string{legacyQuotaSchema, `INSERT INTO relay_quotas (root_session_id, self_left, member_pool_left, updated_at, updated_by, rev)
		VALUES ('sid-1', 0, 0, 7, 'app', 3)`} {
		if _, err := f.m.store.db.Exec(q); err != nil {
			f.t.Fatal(err)
		}
	}
}
