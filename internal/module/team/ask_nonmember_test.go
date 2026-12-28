package teammod

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// A session no team contains (what an external connector's launch creates) can
// still open a hook_ask, the app lists and decides it, and the session's wait
// returns the answer. Fails if begin, list, decide or wait starts requiring a
// team membership.
func TestAsk_SessionOutsideAnyTeamGetsItsAnswer(t *testing.T) {
	f := newFixture(t)
	const sid = "sid-1" // live in the registry fixture, and in no team (none is created here)

	code, body := f.do(http.MethodGet, RosterRoute, nil)
	if code != http.StatusOK || !bytes.Contains(body, []byte(`"teams":[]`)) {
		t.Fatalf("precondition: roster %d %s", code, body)
	}

	code, body = f.do(http.MethodPost, "/api/ask/begin", askBeginBody(sid, "toolu_nt"))
	var begun team.AskBeginResponse
	if err := json.Unmarshal(body, &begun); err != nil || code != http.StatusCreated || begun.ID == "" {
		t.Fatalf("begin: %d %s (%v)", code, body, err)
	}

	code, body = f.do(http.MethodGet, "/api/team/approvals?state=open", nil)
	var listed struct {
		Approvals []team.Approval `json:"approvals"`
	}
	if err := json.Unmarshal(body, &listed); err != nil || code != http.StatusOK || len(listed.Approvals) != 1 ||
		listed.Approvals[0].ID != begun.ID || listed.Approvals[0].Origin.SessionID != sid {
		t.Fatalf("list: %d %s (%v)", code, body, err)
	}

	code, body = f.do(http.MethodPost, "/api/team/approvals/"+begun.ID+"/decide",
		team.DecideRequest{Decision: "approve", Hook: &team.HookDecision{Answers: map[string]string{"紅還是藍？": "藍"}}, Client: appClient()})
	if code != http.StatusOK {
		t.Fatalf("decide: %d %s", code, body)
	}

	code, body = f.do(http.MethodGet, "/api/ask/wait/"+begun.ID+"?wait=25", nil)
	w := decodeWait(t, body)
	if code != http.StatusOK || w.State != team.AskAnsweredRemote || w.Hook == nil || w.Hook.Answers["紅還是藍？"] != "藍" {
		t.Fatalf("wait: %d %+v", code, w)
	}
}
