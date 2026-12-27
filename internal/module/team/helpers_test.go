// internal/module/team/helpers_test.go — test helpers that tests outside the pause files use (moved verbatim out of pause_enter_test.go,
// pause_resume_test.go and pause_release_test.go, so removing those files does not break the others).
package teammod

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

type outboxRow struct {
	Seq           int64
	Session, Kind string
	Text, ReaskID string
	Attempts      int
}

func (f *fixture) outbox() []outboxRow {
	f.t.Helper()
	rows, err := f.m.store.db.Query(`SELECT seq, session_id, kind, text, reask_id, attempts FROM pause_outbox ORDER BY seq`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []outboxRow
	for rows.Next() {
		var r outboxRow
		if err := rows.Scan(&r.Seq, &r.Session, &r.Kind, &r.Text, &r.ReaskID, &r.Attempts); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// pausesBySession lists the pause rows, one entry per (session, cause).
func (f *fixture) pauses() map[string]PauseRow {
	f.t.Helper()
	rows, err := f.m.store.Pauses()
	if err != nil {
		f.t.Fatal(err)
	}
	out := map[string]PauseRow{}
	for _, r := range rows {
		out[r.SessionID+"/"+r.Cause] = r
	}
	return out
}

// enablePauseEntry opens the release gate (pauseEntryEnabled) for one test.
func enablePauseEntry(t *testing.T) {
	t.Helper()
	pauseEntryOn = true
	t.Cleanup(func() { pauseEntryOn = pauseEntryEnabled })
}

// disablePauseEntry closes the release gate (pauseEntryEnabled) for one test: the behaviour before the pause was released.
func disablePauseEntry(t *testing.T) {
	t.Helper()
	pauseEntryOn = false
	t.Cleanup(func() { pauseEntryOn = pauseEntryEnabled })
}

// quotaWorld: the host is unattended, the relay-quota rule is on.
func (f *fixture) quotaWorld() {
	f.t.Helper()
	f.unatt.set(true)
	f.qrule.set(true, nil)
}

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

func (f *fixture) seedPause(sid, cause, role, ref, title string, onSince int64) {
	f.t.Helper()
	p := PauseRow{SessionID: sid, Cause: cause, Role: role, Ref: ref, Title: title, OnSince: onSince, Since: f.clock.Load()}
	if role == team.PauseRoleMember {
		p.TeamID, p.LeadSessionID = uid(1), "sid-1"
	} else if role == team.PauseRoleLead {
		p.TeamID, p.LeadSessionID = uid(1), "sid-1"
	}
	if _, err := f.m.store.AddPause(p); err != nil {
		f.t.Fatal(err)
	}
	f.clock.Add(10)
}

// modHello makes sid's mod say hello at ver (the session must be in the registry).
func (f *fixture) modHello(sid, ver string) {
	f.t.Helper()
	if code, body := f.do(http.MethodPost, "/api/relay/hello", team.RelayHelloRequest{SessionID: sid, ModVersion: ver, Agent: "cc"}); code != http.StatusOK {
		f.t.Fatalf("hello %s: %d %s", sid, code, body)
	}
}

func (f *fixture) switchOff() {
	f.t.Helper()
	off := false
	if code, _, raw := f.putUnattended(team.UnattendedPutRequest{On: &off, Client: team.Client{Kind: "app", Label: "t"}}); code != http.StatusOK {
		f.t.Fatalf("switch off: %d %s", code, raw)
	}
}

func (f *fixture) reconcile() {
	f.t.Helper()
	f.m.reconcilePauses(true)
}

func (f *fixture) tokens() []string {
	f.t.Helper()
	rows, err := f.m.store.db.Query(`SELECT token FROM pause_release_tokens ORDER BY token`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func (f *fixture) beginWith(sid, token string) (int, []byte) {
	f.t.Helper()
	r := beginReq(sid)
	r.ReaskID = token
	return f.do(http.MethodPost, "/api/relay/begin", r)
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
