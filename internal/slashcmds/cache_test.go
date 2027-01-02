package slashcmds

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// joinCtx reports when its Done is first asked for: Get asks only once it is waiting on a flight.
type joinCtx struct {
	context.Context
	once   sync.Once
	joined chan struct{}
}

func newJoinCtx(parent context.Context) *joinCtx {
	return &joinCtx{Context: parent, joined: make(chan struct{})}
}

func (c *joinCtx) Done() <-chan struct{} {
	c.once.Do(func() { close(c.joined) })
	return c.Context.Done()
}

func await[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(5 * time.Second):
		t.Fatal("nothing arrived")
		panic("unreachable")
	}
}

type got struct {
	a   Answer
	err error
}

func getAsync(c *Cache, ctx context.Context, cwd string) <-chan got {
	return getUnder(c, ctx, nil, cwd)
}

func getUnder(c *Cache, ctx, life context.Context, cwd string) <-chan got {
	ch := make(chan got, 1)
	go func() {
		a, err := c.Get(ctx, life, Options{Cwd: cwd})
		ch <- got{a, err}
	}()
	return ch
}

// gate is a fake query that says when it starts and answers when told.
type gate struct {
	started chan string
	release chan got
	calls   atomic.Int32
	active  atomic.Int32
	overlap atomic.Bool
}

func newGate() *gate { return &gate{started: make(chan string, 8), release: make(chan got, 8)} }

func (g *gate) query(_ context.Context, o Options) (Answer, error) {
	g.calls.Add(1)
	if g.active.Add(1) > 1 {
		g.overlap.Store(true)
	}
	defer g.active.Add(-1)
	g.started <- o.Cwd
	r := <-g.release
	return r.a, r.err
}

func named(name string) Answer { return Answer{Commands: []Command{{Name: name}}} }

func TestCacheCallerLeavingDoesNotFailTheOthers(t *testing.T) {
	g := newGate()
	c := &Cache{Query: g.query}
	first, cancel := context.WithCancel(context.Background())
	a := getAsync(c, first, "/p")
	await(t, g.started)
	second := newJoinCtx(context.Background())
	b := getAsync(c, second, "/p")
	await(t, second.joined)
	cancel()
	if r := await(t, a); !errors.Is(r.err, context.Canceled) {
		t.Errorf("first = %v", r.err)
	}
	g.release <- got{a: named("x")}
	if r := await(t, b); r.err != nil || !reflect.DeepEqual(r.a, named("x")) {
		t.Errorf("second = %+v %v", r.a, r.err)
	}
	if n := g.calls.Load(); n != 1 {
		t.Errorf("%d queries", n)
	}
}

func TestCacheSharesAFailureAndForgetsIt(t *testing.T) {
	g := newGate()
	c := &Cache{Query: g.query}
	boom := errors.New("boom")
	first, second := newJoinCtx(context.Background()), newJoinCtx(context.Background())
	a := getAsync(c, first, "/p")
	await(t, g.started)
	b := getAsync(c, second, "/p")
	await(t, second.joined)
	g.release <- got{err: boom}
	for _, ch := range []<-chan got{a, b} {
		if r := await(t, ch); !errors.Is(r.err, boom) {
			t.Errorf("err = %v", r.err)
		}
	}
	g.release <- got{a: named("y")}
	if r := await(t, getAsync(c, context.Background(), "/p")); r.err != nil || !reflect.DeepEqual(r.a, named("y")) {
		t.Errorf("after a failure = %+v %v", r.a, r.err)
	}
	if n := g.calls.Load(); n != 2 {
		t.Errorf("%d queries", n)
	}
}

func TestCacheOneQueryAtATime(t *testing.T) {
	g := newGate()
	c := &Cache{Query: g.query}
	a := getAsync(c, context.Background(), "/a")
	await(t, g.started)
	second := newJoinCtx(context.Background())
	b := getAsync(c, second, "/b")
	await(t, second.joined)
	select {
	case cwd := <-g.started:
		t.Fatalf("%s started while /a was running", cwd)
	case <-time.After(50 * time.Millisecond):
	}
	g.release <- got{a: named("a")}
	await(t, a)
	await(t, g.started)
	g.release <- got{a: named("b")}
	if r := await(t, b); r.err != nil || !reflect.DeepEqual(r.a, named("b")) {
		t.Errorf("b = %+v %v", r.a, r.err)
	}
	if g.overlap.Load() {
		t.Error("two queries ran at once")
	}
}

func TestCacheTimeLimitCoversQueueing(t *testing.T) {
	g := newGate()
	c := &Cache{Query: g.query, Limit: 100 * time.Millisecond}
	a := getAsync(c, context.Background(), "/a")
	await(t, g.started)
	if r := await(t, getAsync(c, context.Background(), "/b")); !errors.Is(r.err, context.DeadlineExceeded) {
		t.Errorf("queued = %v", r.err)
	}
	g.release <- got{a: named("a")}
	await(t, a)
	if n := g.calls.Load(); n != 1 {
		t.Errorf("%d queries, the one that timed out in the queue must not start", n)
	}
}

// The owner's end ends the running query and keeps the queued one from starting.
func TestCacheEndsWithItsLife(t *testing.T) {
	life, stop := context.WithCancel(context.Background())
	started := make(chan string, 2)
	c := &Cache{Query: func(ctx context.Context, o Options) (Answer, error) {
		started <- o.Cwd
		<-ctx.Done()
		return Answer{}, ctx.Err()
	}}
	a := getUnder(c, context.Background(), life, "/a")
	await(t, started)
	second := newJoinCtx(context.Background())
	b := getUnder(c, second, life, "/b")
	await(t, second.joined)
	stop()
	for _, ch := range []<-chan got{a, b} {
		if r := await(t, ch); !errors.Is(r.err, context.Canceled) {
			t.Errorf("err = %v", r.err)
		}
	}
	// a free slot and an ended life are ready together: the query must still not start
	for range 50 {
		if _, err := c.Get(context.Background(), life, Options{Cwd: "/c"}); !errors.Is(err, context.Canceled) {
			t.Fatalf("after the end = %v", err)
		}
	}
	if n := len(started); n != 0 {
		t.Errorf("%d queries started after the end", n)
	}
}

func TestCacheQueryGetsTheDefaultLimit(t *testing.T) {
	var left time.Duration
	c := &Cache{Query: func(ctx context.Context, _ Options) (Answer, error) {
		d, _ := ctx.Deadline()
		left = time.Until(d)
		return Answer{}, nil
	}}
	if _, err := c.Get(context.Background(), nil, Options{}); err != nil {
		t.Fatal(err)
	}
	if left <= 14*time.Second || left > 15*time.Second {
		t.Errorf("limit left = %v", left)
	}
}

// counting answers at once and counts per key.
func counting() (*Cache, map[string]int, *time.Time) {
	calls := map[string]int{}
	now := time.Unix(1000, 0)
	c := &Cache{Now: func() time.Time { return now }, Query: func(_ context.Context, o Options) (Answer, error) {
		calls[o.Cwd+"|"+o.Sources]++
		return named("x"), nil
	}}
	return c, calls, &now
}

func get(t *testing.T, c *Cache, cwd, sources string) Answer {
	t.Helper()
	a, err := c.Get(context.Background(), nil, Options{Cwd: cwd, Sources: sources})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestCacheKeyAndExpiry(t *testing.T) {
	c, calls, now := counting()
	get(t, c, "/p", "")
	get(t, c, "/p", SourcesUser)
	*now = now.Add(10*time.Minute - time.Second)
	if a := get(t, c, "/p", ""); !reflect.DeepEqual(a, named("x")) {
		t.Errorf("cached = %+v", a)
	}
	if want := map[string]int{"/p|": 1, "/p|" + SourcesUser: 1}; !reflect.DeepEqual(calls, want) {
		t.Errorf("calls = %v", calls)
	}
	*now = now.Add(time.Second)
	get(t, c, "/p", "")
	if calls["/p|"] != 2 {
		t.Errorf("an expired answer was served: %v", calls)
	}
}

func TestCacheDropsTheOldestWhenFull(t *testing.T) {
	c, calls, now := counting()
	for i := range 65 {
		get(t, c, fmt.Sprintf("/%d", i), "")
		*now = now.Add(time.Second)
	}
	get(t, c, "/1", "")
	get(t, c, "/64", "")
	if calls["/1|"] != 1 || calls["/64|"] != 1 {
		t.Errorf("a kept answer was asked again: /1=%d /64=%d", calls["/1|"], calls["/64|"])
	}
	get(t, c, "/0", "")
	if calls["/0|"] != 2 {
		t.Errorf("the oldest was kept: %d", calls["/0|"])
	}
}

// What a caller does with an answer must not reach the next one.
func TestCacheAnswerSurvivesAllowed(t *testing.T) {
	c := &Cache{Query: func(context.Context, Options) (Answer, error) {
		return Answer{Commands: []Command{{Name: "team"}, {Name: "mine", Aliases: []string{"lead", "m"}}}}, nil
	}}
	out := Allowed(get(t, c, "/p", "").Commands, Terminal)
	out[0].Aliases[0] = "changed"
	want := []Command{{Name: "team"}, {Name: "mine", Aliases: []string{"lead", "m"}}}
	if a := get(t, c, "/p", ""); !reflect.DeepEqual(a.Commands, want) {
		t.Errorf("cached = %+v", a.Commands)
	}
}
