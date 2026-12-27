package store

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/wwd/wire"
)

// #3839: RaiseAlert reads the alert's row and then writes it. A deferred transaction that has read cannot become the writer when another
// connection has written in between: SQLite answers SQLITE_BUSY at once and does not wait on the busy timeout. wwd writes wwd.db from
// several places (the minute facts, the usage records, the observations, the queue), so a rule's alert was lost now and then
// ("advisor: rule disk_falling: write: database is locked"). The transactions of the store take the write lock when they begin.

// otherWrites writes wwd.db through the store's other tables, as the rest of wwd does, until stop is closed.
func otherWrites(t *testing.T, s *Store, stop <-chan struct{}) *sync.WaitGroup {
	t.Helper()
	var wg sync.WaitGroup
	for w := 0; w < 3; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				// distinct stamps: a start is recorded once per millisecond, and each one is a write transaction of its own
				began := time.Now()
				if err := s.RecordStartAt(time.Now().Add(time.Duration(w*1000000+i)*time.Millisecond), "v", ""); err != nil {
					// #4170: the test's own loop takes the write lock again the moment it lets go, so these writers wait in SQLite's busy
					// handler for as long as the loop runs (measured: not one write of theirs lands before it ends), and a loop of slow
					// commits outlasts the busy timeout. That is their wait, not a failure of what is tested: they try again, and at
					// once, since a writer that only waited held nothing that it could keep from the others.
					if strings.Contains(err.Error(), "SQLITE_BUSY") {
						continue
					}
					t.Errorf("other writer: %v", err)
					return
				}
				// Not a loop that never lets go: SQLite's busy handler polls and is not fair, so a writer that comes back at once keeps
				// the others from the lock. A fixed pause is not enough: it is a share of the cycle that shrinks as the commits get slow,
				// and on a loaded host (#4170: fsync at 27 ms, not 1.3 ms) 200 microseconds left the lock free under 1% of the time, which
				// kept RaiseAlert itself waiting past the busy timeout. Resting three times as long as the write took (its wait for the
				// lock included), each of them holds the lock a quarter of the time at most and the three together three quarters, whatever
				// the disk does, and their writes still come close enough together to cross a read and a write.
				select {
				case <-stop:
					return
				case <-time.After(max(200*time.Microsecond, 3*time.Since(began))):
				}
			}
		}()
	}
	return &wg
}

func TestRaiseAlertWhileOtherWritersWriteNeverFailsWithBusy(t *testing.T) {
	s := openAlerts(t)
	stop := make(chan struct{})
	others := otherWrites(t, s, stop)

	const rounds = 400
	for i := 0; i < rounds; i++ {
		a := wire.Alert{Key: fmt.Sprintf("disk_falling:%d", i%5), Kind: wire.AlertDiskLow, Level: wire.AlertPush, Detail: fmt.Sprintf("%d GB", i)}
		if _, err := s.RaiseAlert(a, at0.Add(time.Duration(i)*time.Second)); err != nil {
			close(stop)
			others.Wait()
			t.Fatalf("round %d: %v", i, err)
		}
	}
	close(stop)
	others.Wait()
}

func TestClearAlertWhileOtherWritersWriteNeverFailsWithBusy(t *testing.T) {
	s := openAlerts(t)
	stop := make(chan struct{})
	others := otherWrites(t, s, stop)
	defer func() { close(stop); others.Wait() }()

	for i := 0; i < 400; i++ {
		if _, err := s.RaiseAlert(diskLow("1 GB"), at0.Add(time.Duration(i)*time.Second)); err != nil {
			t.Fatalf("raise %d: %v", i, err)
		}
		if _, err := s.ClearAlert(diskLow("").Key, at0.Add(time.Duration(i)*time.Second)); err != nil {
			t.Fatalf("clear %d: %v", i, err)
		}
	}
}
