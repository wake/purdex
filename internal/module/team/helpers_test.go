// internal/module/team/helpers_test.go — test helpers that tests outside the pause files use (moved verbatim out of pause_enter_test.go,
// pause_resume_test.go and pause_release_test.go, so removing those files does not break the others).
package teammod

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// disablePauseEntry does nothing now: the pause is gone, so there is no gate to close. The four quota test files still call it; it goes
// with them in phase 7.
func disablePauseEntry(t *testing.T) { t.Helper() }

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
