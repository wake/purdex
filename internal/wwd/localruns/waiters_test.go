package localruns

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wake/purdex/internal/wwd/wire"
	"github.com/wake/purdex/internal/wwd/worker/locks"
)

// lane is a service with a clock that only the test moves.
type lane struct {
	t   *testing.T
	s   *Service
	tb  *locks.Table
	now time.Time
}

func newLane(t *testing.T, q Queue) *lane {
	l := &lane{t: t, now: time.Unix(1_800_000_000, 0)}
	l.s, l.tb = newService(q)
	l.s.Now = func() time.Time { return l.now }
	return l
}

// ask registers a run as the waiter (none for "") and says the status and the job id of a run that was let in.
func (l *lane) ask(waiter string, body []byte) (int, string) {
	l.t.Helper()
	path := "/v1/local-runs"
	if waiter != "" {
		path += "?waiter=" + url.QueryEscape(waiter)
	}
	rec := httptest.NewRecorder()
	l.s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
	switch rec.Code {
	case http.StatusOK:
		r, err := wire.DecodeLenient[wire.LocalRunResponse](rec.Body.Bytes())
		if err != nil {
			l.t.Fatal(err)
		}
		return rec.Code, r.ID
	case http.StatusConflict: // what the client decodes: a body it cannot read would end the wait
		if b, err := wire.DecodeLenient[wire.LocksBusy](rec.Body.Bytes()); err != nil || len(b.Keys) == 0 {
			l.t.Fatalf("the 409 body %s: %v", rec.Body, err)
		}
	}
	return rec.Code, ""
}

func (l *lane) want(waiter string, status int, keys ...string) string {
	l.t.Helper()
	got, id := l.ask(waiter, request(l.t, keys...))
	if got != status {
		l.t.Fatalf("waiter %q for %v at %s: %d, want %d", waiter, keys, l.now.Format("15:04:05.000"), got, status)
	}
	return id
}

// hold takes keys as a job that is not a fast-lane run.
func (l *lane) hold(keys ...string) *locks.Hold {
	l.t.Helper()
	h, err := l.tb.Acquire(fmt.Sprintf("j_other_%v", keys), keys, nil)
	if err != nil {
		l.t.Fatal(err)
	}
	return h
}

const (
	ok   = http.StatusOK
	busy = http.StatusConflict
	full = http.StatusTooManyRequests
)

func TestWaitersForALockGetItInTheOrderTheyCame(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	l.want("a", busy, "go")
	l.want("b", busy, "go")
	h.Release()
	// the lock is free, and whoever asks first is not who gets it
	l.want("b", busy, "go")
	l.want("new", busy, "go")
	id := l.want("a", ok, "go")
	l.want("b", busy, "go")
	l.s.end(id)
	l.want("new", busy, "go")
	id = l.want("b", ok, "go")
	l.s.end(id)
	l.want("new", ok, "go")
}

func TestAWaiterThatStoppedAskingHoldsNobodyBack(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	l.want("a", busy, "go")
	h.Release()
	l.now = l.now.Add(15 * time.Second)
	l.want("b", busy, "go")
	l.now = l.now.Add(time.Millisecond)
	l.want("b", ok, "go")
}

func TestAWaiterThatComesBackHasItsPlaceForTenMinutes(t *testing.T) {
	for _, c := range []struct {
		away  time.Duration
		first string
		then  string
	}{{10 * time.Minute, "a", "b"}, {10*time.Minute + time.Millisecond, "b", "a"}} {
		l := newLane(t, &fakeQueue{})
		h := l.hold("go")
		l.want("a", busy, "go")
		l.want("b", busy, "go")
		// b goes on asking, a does not
		l.now = l.now.Add(c.away / 2)
		l.want("b", busy, "go")
		l.now = l.now.Add(c.away - c.away/2)
		l.want("b", busy, "go")
		l.want("a", busy, "go")
		h.Release()
		l.want(c.then, busy, "go")
		l.want(c.first, ok, "go")
	}
}

func TestAWaiterWithoutASlotHoldsNobodyBackAndKeepsItsPlace(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	noHeavy := false
	l.s.Room = func(heavy bool, _ wire.Slots) []string {
		if heavy && noHeavy {
			return []string{"slots_full"}
		}
		return nil
	}
	heavy := func(want int) string {
		t.Helper()
		got, id := l.ask("a", slotRequest(t, true, "go"))
		if got != want {
			t.Fatalf("the heavy run: %d, want %d", got, want)
		}
		return id
	}
	h := l.hold("go")
	heavy(busy)
	l.want("b", busy, "go")
	l.want("c", busy, "go")
	noHeavy = true
	heavy(full)
	h.Release()
	id := l.want("b", ok, "go") // the lock is free and the one in front cannot use it
	noHeavy = false
	heavy(busy)
	l.s.end(id)
	l.want("c", busy, "go")
	heavy(ok)
}

// An answer about a slot does not bring back a place that is over.
func TestARefusalForASlotDoesNotRenewAPlaceThatIsOver(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	l.want("a", busy, "go")
	l.now = l.now.Add(waiterKept + time.Millisecond)
	l.s.Room = func(bool, wire.Slots) []string { return []string{"slots_full"} }
	l.want("a", full, "go")
	l.s.Room = nil
	l.want("b", busy, "go")
	l.want("a", busy, "go")
	h.Release()
	l.want("b", ok, "go")
}

// A run refused for a slot before it ever met the lock has no place: the slots are not first come, first served.
func TestARefusalForASlotAloneGivesNoPlace(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	l.s.Room = func(bool, wire.Slots) []string { return []string{"slots_full"} }
	l.want("a", full, "go")
	l.s.Room = nil
	l.want("b", ok, "go")
}

func TestAWaiterForTwoLocksHoldsBackOneThatWantsEither(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("db")
	l.want("a", busy, "go", "db")
	l.want("b", busy, "go") // free, and a's next
	l.want("c", ok, "tmux")
	l.want("d", ok)
	h.Release()
	l.want("a", ok, "db", "go")
}

// A pdx from before the waiters has no name: it is treated as it was then.
func TestACallerWithNoNameHasNoPlaceAndIsNotHeldBack(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	l.want("", busy, "go")
	h.Release()
	id := l.want("a", ok, "go") // the one with no name is not in front
	l.want("b", busy, "go")
	l.s.end(id)
	l.want("", ok, "go") // nor behind b
}

func TestAFullTableOfWaitersTurnsNobodyAway(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	for i := range maxWaiters {
		l.want(fmt.Sprint("w", i), busy, "go")
	}
	l.want("over", busy, "go")
	h.Release()
	l.want("w1", busy, "go") // who has a place still waits for it
	l.s.end(l.want("over", ok, "go"))
	l.s.end(l.want("w0", ok, "go")) // and has it
	// what nobody asks for any more makes room again
	l.now = l.now.Add(waiterKept + time.Millisecond)
	h = l.hold("go")
	l.want("x", busy, "go")
	l.want("y", busy, "go")
	h.Release()
	l.want("y", busy, "go")
}

func TestANameTooLongIsNoName(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	l.want(string(bytes.Repeat([]byte("x"), 65)), busy, "go")
	h.Release()
	l.want("a", ok, "go")
}

// A caller that gets another answer than "busy" does not ask again: its place is not kept for it.
func TestARegistrationThatFailsGivesItsPlaceUp(t *testing.T) {
	q := &fakeQueue{}
	l := newLane(t, q)
	h := l.hold("go")
	l.want("a", busy, "go")
	h.Release()
	q.err = errors.New("disk")
	l.want("a", http.StatusServiceUnavailable, "go")
	q.err = nil
	l.want("b", ok, "go")
}

// Looking at the places, taking the lock and being given a place are one step: a caller that is between them when the lock is freed would
// take it from the one that waits. Each of the others asks once, so each is told to wait: the lock is held, or a is in front. They ask for
// very many keys, which are sorted on the way to the lock table: that makes the middle long enough to be met.
func TestACallerInTheMiddleOfAskingDoesNotOvertakeAWaiter(t *testing.T) {
	req, err := wire.Decode[wire.LocalRunRequest](request(t, "go"))
	if err != nil {
		t.Fatal(err)
	}
	many := []string{"go"}
	for i := range 20_000 {
		many = append(many, fmt.Sprint("k", (i*7919)%20_000))
	}
	for round := range 24 {
		l := newLane(t, &fakeQueue{})
		h := l.hold("go")
		ask := func(name string, keys []string) int {
			r := req
			r.Waiter, r.Locks = name, keys
			_, code, _ := l.s.Register(t.Context(), r)
			return code
		}
		var wg sync.WaitGroup
		var overtook atomic.Int32
		for i := range 4 {
			wg.Go(func() {
				if ask(fmt.Sprint("b", i), many) == ok {
					overtook.Add(1)
				}
			})
		}
		for range round % 8 { // a comes at another moment of their asking in every round
			_ = locks.ValidateKeys(many[:10_000])
		}
		if code := ask("a", []string{"go"}); code != busy {
			t.Fatalf("a: %d while the lock is held", code)
		}
		h.Release()
		wg.Wait()
		if n := overtook.Load(); n != 0 {
			t.Fatalf("round %d: %d callers took the lock from a waiter", round, n)
		}
	}
}

// A caller that is sent back does not keep the last slot from another meanwhile: that one would be told "no slot", hold nobody back for it,
// and lose the lock to the one behind it.
func TestACallerThatIsSentBackNeverTakesTheSlotOfAnother(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	l.s.Room = room(wire.Slots{Light: 1}, nil)
	l.hold("go")
	req, err := wire.Decode[wire.LocalRunRequest](request(t, "go"))
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var noSlot atomic.Int32
	for i := range 8 {
		wg.Go(func() {
			r := req
			r.Waiter = fmt.Sprint("w", i)
			for range 2000 {
				if _, code, _ := l.s.Register(t.Context(), r); code != busy {
					noSlot.Add(1)
				}
			}
		})
	}
	wg.Wait()
	if n := noSlot.Load(); n != 0 {
		t.Fatalf("%d of 16000 questions were not answered with the busy lock, though no run has the slot", n)
	}
}

func TestManyWaitersAtOnceAllGetTheLockOnce(t *testing.T) {
	l := newLane(t, &fakeQueue{})
	h := l.hold("go")
	body := request(t, "go")
	var wg sync.WaitGroup
	round := func() (in []string) {
		var mu sync.Mutex
		for i := range 8 {
			wg.Go(func() {
				if code, id := l.ask(fmt.Sprint("w", i), body); code == ok {
					mu.Lock()
					in = append(in, id)
					mu.Unlock()
				}
			})
		}
		wg.Wait()
		return in
	}
	if in := round(); len(in) != 0 {
		t.Fatalf("let in while the lock is held: %v", in)
	}
	h.Release()
	for n := range 8 { // one round lets in the first of those who are left, or nobody is left out for good
		in := round()
		if len(in) != 1 {
			t.Fatalf("round %d let in %v, want one", n, in)
		}
		l.s.end(in[0])
	}
}
