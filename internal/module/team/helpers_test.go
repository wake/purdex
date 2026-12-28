// internal/module/team/helpers_test.go — test helpers that tests outside the pause files use (moved verbatim out of pause_enter_test.go,
// pause_resume_test.go and pause_release_test.go, so removing those files does not break the others).
package teammod

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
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

// seedSelfCard stores what an older daemon's begin without a person token left (that card path is retired): the op awaiting approval
// and its open self_relay card, with the fields handleRelayBegin wrote. r gives the request: session, usage, request_id, manual, reuse_op.
func (f *fixture) seedSelfCard(r team.RelayBeginRequest) team.RelayBeginResponse {
	f.t.Helper()
	origin, ok, err := f.m.origins.ResolveOriginBySession(r.SessionID)
	if err != nil || !ok {
		f.t.Fatalf("origin %s: ok=%v err=%v", r.SessionID, ok, err)
	}
	opID, reqID := f.m.newID(), r.RequestID
	if reqID == "" {
		reqID = f.m.newID()
	}
	sp := team.SelfRelayPayload{OpID: opID, UsedPercentage: r.UsedPercentage, Window: r.Window, Manual: r.Manual, ReuseOp: r.ReuseOp}
	if u, ok := f.m.usage.ContextUsage(r.SessionID); ok {
		sp.ModelID, sp.Effort = u.ModelID, u.Effort
	}
	payload, err := json.Marshal(sp)
	if err != nil {
		f.t.Fatal(err)
	}
	now, pct, deadlineS := f.m.now(), r.UsedPercentage, int64(team.SelfRelayDeadlineS)
	op := team.RelayOp{
		ID: opID, Kind: team.RelayKindSelf, HostID: f.m.hostID(), SessionID: origin.SessionID, Ref: origin.Ref,
		RequestID: reqID, State: team.RelayAwaitingApproval, HandoffPath: filepath.Join(f.m.relayDir, opID+".md"),
		UsedPercentage: &pct, CreatedAt: now, UpdatedAt: now, PID: origin.PID, PaneID: paneOf(origin.Tmux), ProcStart: origin.ProcStart,
	}
	row := team.Approval{
		ID: reqID, Kind: team.KindSelfRelay, HostID: f.m.hostID(), Origin: origin, Payload: payload, State: team.StateOpen,
		CreatedAt: now, DeadlineAt: now + deadlineS*1000, LeaseUntil: now + team.LeaseS*1000,
	}
	if err := f.m.store.CreateRelayOp(op); err != nil {
		f.t.Fatal(err)
	}
	if _, _, inserted, err := f.m.store.Create(row, requestHash(team.KindSelfRelay, origin.SessionID, int(deadlineS), payload)); err != nil || !inserted {
		f.t.Fatalf("seed card %s: inserted=%v err=%v", reqID, inserted, err)
	}
	return team.RelayBeginResponse{Op: op, RequestID: reqID}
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
