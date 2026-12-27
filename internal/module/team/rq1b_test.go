package teammod

import (
	"errors"
	"fmt"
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

// Of two automatic approvals racing for the last unit of one chain exactly one wins; the other's transaction rolls
// back with its row open. Mutation gate: read-then-write instead of the guarded UPDATE → red (or flaky).
func TestQuotaRule_TwoApprovalsForTheLastUnit(t *testing.T) {
	s := openTestStore(t)
	lineage(t, s, "s1", "root")
	lineage(t, s, "s2", "root")
	one := 1
	if _, _, err := s.SetRelayQuota("root", &one, nil, 1, "app"); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a1", "a2"} {
		a := openApproval(id, "s"+id[1:], 1000)
		a.Kind = team.KindSelfRelay
		if _, _, _, err := s.Create(a, "h-"+id); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wins := make([]bool, 2)
	for i, id := range []string{"a1", "a2"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := approvedClose(2000, nil)
			c.SpendQuota = true
			_, wins[i], _, errs[i] = s.CloseSelfRelayApproved(id, c, "s"+id[1:])
		}()
	}
	wg.Wait()
	won, exhausted := 0, 0
	for i := range errs {
		switch {
		case errs[i] == nil && wins[i]:
			won++
		case errors.Is(errs[i], ErrQuotaExhausted):
			exhausted++
		}
	}
	if won != 1 || exhausted != 1 {
		t.Fatalf("wins=%v errs=%v, want one approval and one ErrQuotaExhausted", wins, errs)
	}
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM approval_requests WHERE state = 'open'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("%d rows still open (%v), want the loser's one", n, err)
	}
	if q, _, _ := s.RelayQuotaOf("s1"); q.SelfLeft != 0 {
		t.Fatalf("self_left %d, want 0 (never negative)", q.SelfLeft)
	}
}

// The 610 rule: what the rule adds to one automatic approval. A 10-deep chain on a lineage of 5 000 other rows; each
// iteration closes one fresh open self_relay row with the spend, in its own transaction on a file database.
func BenchmarkQuotaRule_ApproveWithSpendOn10DeepChain(b *testing.B) {
	s, err := OpenStore(b.TempDir() + "/team.db")
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	for i := 0; i < 5000; i++ {
		if _, err := s.db.Exec(`INSERT INTO session_lineage (session_id, predecessor_session_id, predecessor_ref, op_id, at) VALUES (?, ?, '_x', ?, 1)`,
			fmt.Sprintf("o%d", i), fmt.Sprintf("o%d-pred", i), fmt.Sprintf("op%d", i)); err != nil {
			b.Fatal(err)
		}
	}
	for i := 1; i <= 10; i++ {
		if _, err := s.db.Exec(`INSERT INTO session_lineage (session_id, predecessor_session_id, predecessor_ref, op_id, at) VALUES (?, ?, '_x', ?, 1)`, fmt.Sprintf("c%d", i), fmt.Sprintf("c%d", i-1), fmt.Sprintf("cop%d", i)); err != nil {
			b.Fatal(err)
		}
	}
	big := 99
	if _, _, err := s.SetRelayQuota("c0", &big, nil, 1, "app"); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		if i%90 == 0 { // keep the chain's quota above 0
			if _, _, err := s.SetRelayQuota("c0", &big, nil, 1, "app"); err != nil {
				b.Fatal(err)
			}
		}
		id := fmt.Sprintf("a%d", i)
		a := openApproval(id, "c10", 1000)
		a.Kind = team.KindSelfRelay
		if _, _, _, err := s.Create(a, "h-"+id); err != nil {
			b.Fatal(err)
		}
		c := approvedClose(2000, nil)
		c.SpendQuota = true
		b.StartTimer()
		if _, won, _, err := s.CloseSelfRelayApproved(id, c, "c10"); err != nil || !won {
			b.Fatalf("close: %v %v", won, err)
		}
	}
}

// Same without the spend, for the difference.
func BenchmarkQuotaRule_ApproveWithoutSpend(b *testing.B) {
	s, err := OpenStore(b.TempDir() + "/team.db")
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		id := fmt.Sprintf("a%d", i)
		a := openApproval(id, "c10", 1000)
		a.Kind = team.KindSelfRelay
		if _, _, _, err := s.Create(a, "h-"+id); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		if _, won, _, err := s.CloseSelfRelayApproved(id, approvedClose(2000, nil), "c10"); err != nil || !won {
			b.Fatalf("close: %v %v", won, err)
		}
	}
}

// held is [] when nothing waits (read and none), never absent.
func TestQuotaRule_HeldIsAnEmptyListWhenNothingWaits(t *testing.T) {
	f := newFixture(t)
	_, raw := f.do(http.MethodGet, UnattendedRoute, nil)
	if !strings.Contains(string(raw), `"held":[]`) {
		t.Fatalf("%s, want \"held\":[]", raw)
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
