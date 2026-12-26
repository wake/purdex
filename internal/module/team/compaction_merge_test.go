package teammod

import (
	"fmt"
	"sync"
	"testing"

	"github.com/wake/purdex/internal/team"
)

func TestMergeCompactionOverride_KeepsBothAndIsAtomic(t *testing.T) {
	s := openTestStore(t)
	if err := s.MergeCompactionOverride("a", team.CompactionOverride{Idle: ptr(false)}, 1); err != nil {
		t.Fatal(err)
	}
	if err := s.MergeCompactionOverride("a", team.CompactionOverride{Threshold: ptr(50)}, 2); err != nil {
		t.Fatal(err)
	}
	if o, _ := s.CompactionOverride("a"); o.Idle == nil || *o.Idle || o.Threshold == nil || *o.Threshold != 50 {
		t.Fatalf("merge lost a field: %+v", o)
	}
	// The race is between the two writers of one session, so one pair runs at a time: a hundred writers at once can
	// outlast the store's 5 s busy_timeout on a loaded host (SQLITE_BUSY in the 806 release gate).
	for i := 0; i < 50; i++ {
		sid := fmt.Sprintf("c%d", i)
		var wg, ready sync.WaitGroup
		start := make(chan struct{}) // both writers of the pair leave together, once both are at the gate
		for _, p := range []team.CompactionOverride{{Idle: ptr(false)}, {Threshold: ptr(40)}} {
			wg.Add(1)
			ready.Add(1)
			go func() {
				defer wg.Done()
				ready.Done()
				<-start
				if err := s.MergeCompactionOverride(sid, p, 1); err != nil {
					t.Error(err)
				}
			}()
		}
		ready.Wait()
		close(start)
		wg.Wait()
	}
	for i := 0; i < 50; i++ {
		if o, _ := s.CompactionOverride(fmt.Sprintf("c%d", i)); o.Idle == nil || o.Threshold == nil {
			t.Fatalf("session c%d lost a concurrent set: %+v", i, o)
		}
	}
}
