package teammod

import (
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// RQ-1b (#2062): the rule that spends a quota, behind the hostconfig switch relay_quota (default off).

// fakeQuotaRule is the hostconfig RelayQuotaReader of these tests.
type fakeQuotaRule struct {
	mu  sync.Mutex
	on  bool
	err error
}

func (q *fakeQuotaRule) RelayQuotaRule() (bool, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.on, q.err
}

func (q *fakeQuotaRule) set(on bool, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.on, q.err = on, err
}

func (f *fixture) selfLeft(sid string) int {
	f.t.Helper()
	q, _, err := f.m.store.RelayQuotaOf(sid)
	if err != nil {
		f.t.Fatal(err)
	}
	return q.SelfLeft
}

func (f *fixture) setQuota(sid string, self int) {
	f.t.Helper()
	if _, _, err := f.m.store.SetRelayQuota(sid, &self, nil, f.clock.Load(), "app"); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) rowState(id string) team.State {
	f.t.Helper()
	a, ok, err := f.m.store.Get(id)
	if err != nil || !ok {
		f.t.Fatalf("get %s: %v %v", id, ok, err)
	}
	return a.State
}

// (An exhausted begin while unattended no longer opens a card: the session is paused instead — UP-2a, pause_enter_test.go. The held
// card of a request that was OPEN when the switch went on is the sweep's, below.)

// A person's click spends nothing, with the rule on and the quota at 0. Mutation gate: spend on a click → red.
func TestQuotaRule_AClickSpendsNothing(t *testing.T) {
	f := newFixture(t)
	f.qrule.set(true, nil)
	f.setQuota("sid-1", 3)
	b := f.begin("sid-1") // unattended off
	if code, body := f.decide(b.RequestID, "approve"); code != http.StatusOK {
		t.Fatalf("click: %d %s", code, body)
	}
	if n := f.selfLeft("sid-1"); n != 3 {
		t.Fatalf("self_left %d after a click, want 3", n)
	}
}

func (f *fixture) quotaEvents(sub interface{ SendCh() <-chan []byte }) []string {
	var out []string
	for {
		select {
		case raw := <-sub.SendCh():
			if strings.Contains(string(raw), team.RelayQuotaEventType) {
				out = append(out, string(raw))
			}
			continue
		default:
		}
		return out
	}
}
