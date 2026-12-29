package teammod

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
)

// The mod reports every compaction; the daemon takes it in, drops a stale fresh half and tells nobody.

func (f *fixture) compacted(sid, trigger string) (int, team.RelayCompactedResponse) {
	f.t.Helper()
	code, raw := f.do(http.MethodPost, "/api/relay/compacted", team.RelayCompactedRequest{SessionID: sid, Trigger: trigger})
	var res team.RelayCompactedResponse
	if code == http.StatusOK {
		if err := json.Unmarshal(raw, &res); err != nil {
			f.t.Fatal(err)
		}
	}
	return code, res
}

func TestCompacted_IsTakenInAndTellsNobody(t *testing.T) {
	f := noticeFixture(t)
	for _, trigger := range []string{"auto", "idle", "manual"} {
		for _, sid := range []string{"sid-ma", "sid-1", "sid-nobody"} {
			if code, res := f.compacted(sid, trigger); code != http.StatusOK || res.Noticed {
				t.Fatalf("%s %s: %d %+v, want 200 not noticed", sid, trigger, code, res)
			}
		}
	}
	if code, _ := f.compacted("", "auto"); code != http.StatusBadRequest {
		t.Fatalf("empty session = %d, want 400", code)
	}
	if code, _ := f.compacted("sid-ma", "sideways"); code != http.StatusBadRequest {
		t.Fatalf("unknown trigger = %d, want 400", code)
	}
	time.Sleep(100 * time.Millisecond)
	if n := len(f.sender.calls()); n != 0 {
		t.Fatalf("%d messages, want 0", n)
	}
}
