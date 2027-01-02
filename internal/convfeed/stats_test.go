package convfeed

import (
	"context"
	"sync"
	"testing"
	"time"
)

// measured refreshes e from m with a fresh ReadStats.
func measured(t *testing.T, e *Entry, s Source) ReadStats {
	t.Helper()
	st := &ReadStats{}
	s.Stats = st
	refresh(t, e, s)
	return *st
}

// read is one request on a cache: acquire, refresh, release.
func read(t *testing.T, c *Cache, id string, m *memFile) ReadStats {
	t.Helper()
	e, release := acquire(t, c, id)
	defer release()
	return measured(t, e, src(m, "f", true))
}

func wantCache(t *testing.T, got ReadStats, want CacheResult) {
	t.Helper()
	if got.Cache != want {
		t.Errorf("cache = %q, want %q", got.Cache, want)
	}
}

func TestStats_FirstHitIdleEvictedAndReset(t *testing.T) {
	c, clk := newTestCache(1)
	a, b := newMem(idle(2)...), newMem(idle(1)...)
	wantCache(t, read(t, c, "a", a), CacheFirst)
	wantCache(t, read(t, c, "a", a), CacheHit)
	clk.Advance(DefaultIdle)
	wantCache(t, read(t, c, "a", a), CacheIdle)
	wantCache(t, read(t, c, "b", b), CacheFirst)
	wantCache(t, read(t, c, "a", a), CacheEvicted)
	a.Set(joinLines(idle(1))) // shrunk: another file
	wantCache(t, read(t, c, "a", a), CacheReset)
	wantCache(t, read(t, c, "a", a), CacheHit)
}

func TestStats_AFailedReadKeepsTheReason(t *testing.T) {
	c, clk := newTestCache(16)
	m := newMem(idle(1)...)
	read(t, c, "a", m)
	clk.Advance(DefaultIdle)
	e, release := acquire(t, c, "a")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	st := &ReadStats{}
	if _, err := e.Refresh(ctx, Source{File: m, Identity: "f", Stats: st}); err == nil {
		t.Fatal("a cancelled read succeeded")
	}
	wantCache(t, *st, CacheIdle)
	release()
	wantCache(t, read(t, c, "a", m), CacheIdle)
}

func TestStats_AFailedRereadAfterARewriteIsReset(t *testing.T) {
	c, _ := newTestCache(16)
	m := newMem(idle(2)...)
	read(t, c, "a", m)
	e, release := acquire(t, c, "a")
	defer release()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := e.Refresh(ctx, Source{File: m, Identity: "another", Stats: &ReadStats{}}); err == nil {
		t.Fatal("a cancelled read succeeded")
	}
	wantCache(t, measured(t, e, src(m, "another", true)), CacheReset)
}

func TestStats_DroppedBeforeAnyReadIsStillFirst(t *testing.T) {
	c, clk := newTestCache(16)
	_, release := acquire(t, c, "a")
	release()
	clk.Advance(DefaultIdle)
	wantCache(t, read(t, c, "a", newMem(idle(1)...)), CacheFirst)
}

func TestStats_AFullRecordOfDropsAnswersOther(t *testing.T) {
	c, clk := newTestCache(16)
	m := newMem(idle(1)...)
	read(t, c, "a", m)
	c.mu.Lock()
	c.gone = map[string]CacheResult{}
	for i := 0; i < goneMax; i++ {
		c.gone[uid(i)] = CacheIdle
	}
	c.mu.Unlock()
	clk.Advance(DefaultIdle)
	wantCache(t, read(t, c, "a", m), CacheIdle) // the reason recorded after the record was emptied
	wantCache(t, read(t, c, "never", m), CacheOther)
}

func TestStats_BytesAndNewBytes(t *testing.T) {
	m := newMem(idle(1)...)
	e := NewEntry(sidA)
	st := measured(t, e, src(m, "f", true))
	if size := int64(len(m.bytes())); st.Bytes != size || st.NewBytes != size {
		t.Errorf("first read: bytes %d new %d, want %d", st.Bytes, st.NewBytes, size)
	}
	line := assistantText("more", 9, "more")
	m.Append(line)
	m.AppendRaw([]byte(`{"type":`))
	st = measured(t, e, src(m, "f", true))
	if want := int64(len(line)) + 1; st.NewBytes != want {
		t.Errorf("one more line: new %d, want %d", st.NewBytes, want)
	}
	if st.Lock < 0 || st.Parse <= 0 || st.Done.IsZero() {
		t.Errorf("times: %+v", st)
	}
}

func TestStats_BytesCountEarlierFiles(t *testing.T) {
	s := &split{earlier: []*memFile{newMem(turns(0, 2)...)}, cur: newMem(turns(2, 3)...), id: "cur"}
	st := measured(t, NewEntry(sidA), s.source())
	want := int64(len(s.earlier[0].bytes()) + len(s.cur.bytes()))
	if st.Bytes != want || st.NewBytes != want || st.Search <= 0 {
		t.Errorf("bytes %d new %d search %v, want %d", st.Bytes, st.NewBytes, st.Search, want)
	}
}

func TestStats_CopySinceIsTheCopyMadeAfterThisRead(t *testing.T) {
	m := newMem(idle(50)...)
	e := NewEntry(sidA)
	st := measured(t, e, src(m, "f", true))
	e.UserMessages() // the pairing copies before the window does
	e.Window(1, -1, everything)
	if e.CopySince(st.Done) <= 0 {
		t.Errorf("CopySince = %v, want the copy's time", e.CopySince(st.Done))
	}
	st = measured(t, e, src(m, "f", true))
	e.Window(1, -1, everything)
	if d := e.CopySince(st.Done); d != 0 {
		t.Errorf("nothing new: CopySince = %v, want 0", d)
	}
}

func TestStats_ViewWaited(t *testing.T) {
	e := NewEntry(sidA)
	refresh(t, e, src(newMem(idle(1)...), "f", true))
	budget := func(Header, string) func([]byte) bool { return everything }
	e.mu.Lock()
	started := make(chan struct{})
	got := make(chan time.Duration, 2)
	go func() {
		close(started)
		v := e.View(1, -1, budget, nil)
		got <- v.Waited
		v, _, _ = e.ViewAround(1, "no such item", budget, nil)
		got <- v.Waited
	}()
	<-started
	for deadline := time.Now().Add(20 * time.Millisecond); time.Now().Before(deadline); { // hold the lock while the view waits
	}
	e.mu.Unlock()
	if w := <-got; w <= 0 {
		t.Errorf("View waited %v", w)
	}
	<-got
}

func TestStats_EvictionAndReadsAtOnce(t *testing.T) {
	c, _ := newTestCache(1)
	m := newMem(idle(3)...)
	var wg sync.WaitGroup
	for _, id := range []string{"a", "b", "a", "b"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				e, release, err := c.Acquire(context.Background(), id)
				if err != nil { // the other one is pinned
					continue
				}
				st := &ReadStats{}
				_, err = e.Refresh(context.Background(), Source{File: m, Identity: "f", Stats: st})
				e.CopySince(st.Done)
				release()
				if err != nil || st.Cache == "" {
					t.Errorf("cache %q, err %v", st.Cache, err)
					return
				}
			}
		}()
	}
	wg.Wait()
}

func TestStats_NoStatsSameModel(t *testing.T) {
	m := newMem(idle(3)...)
	a, b := NewEntry(sidA), NewEntry(sidA)
	refresh(t, a, src(m, "f", true))
	measured(t, b, src(m, "f", true))
	if model(t, a) != model(t, b) {
		t.Error("measuring changed the model")
	}
}
