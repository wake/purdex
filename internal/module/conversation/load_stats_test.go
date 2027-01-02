package conversation

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/store"
)

// fakeLoads records what the writer stores; block (when set) holds every write until it is closed.
type fakeLoads struct {
	block   chan struct{}
	entered chan struct{}
	reads   chan store.ConversationRead
	opens   chan store.ConversationOpen
}

func newFakeLoads() *fakeLoads {
	return &fakeLoads{entered: make(chan struct{}, 1000), reads: make(chan store.ConversationRead, 1000), opens: make(chan store.ConversationOpen, 1000)}
}

func (f *fakeLoads) hold() {
	f.entered <- struct{}{}
	if f.block != nil {
		<-f.block
	}
}

func (f *fakeLoads) AddRead(_ context.Context, r store.ConversationRead) error {
	f.hold()
	f.reads <- r
	return nil
}

func (f *fakeLoads) AddOpen(_ context.Context, o store.ConversationOpen) error {
	f.hold()
	f.opens <- o
	return nil
}

func recv[T any](t *testing.T, ch chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(5 * time.Second):
		var zero T
		t.Fatal("nothing arrived")
		return zero
	}
}

func loadEnv(t *testing.T) (*env, *fakeLoads) {
	t.Helper()
	e := newEnv(t)
	f := newFakeLoads()
	e.mod.WithLoadStore(f, time.Now().Add(-time.Minute))
	t.Cleanup(func() { e.mod.Close() })
	return e, f
}

const loadURL = "/api/conversations/claude/" + sid

// waitSignal is a context that says when somebody began to wait on it.
type waitSignal struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func (w *waitSignal) Done() <-chan struct{} {
	w.once.Do(func() { close(w.waiting) })
	return w.Context.Done()
}

func newWaitSignal(ctx context.Context) *waitSignal {
	return &waitSignal{Context: ctx, waiting: make(chan struct{})}
}

func (e *env) getCtx(ctx context.Context, url string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, httptest.NewRequest("GET", url, nil).WithContext(ctx))
	return w
}

func TestLoadStats_EveryKindIsRecorded(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(5))
	first := decode(t, e.get(loadURL+"?turns=2&before="))
	r := recv(t, f.reads)
	assert.Equal(t, []any{"claude", sid, "newest", "first", "ok", int64(5)}, []any{r.Provider, r.SessionID, r.Kind, r.Cache, r.Outcome, r.Turns})
	assert.Positive(t, r.At)
	assert.Positive(t, r.TotalMs)
	assert.Positive(t, r.ResolveMs)
	assert.Positive(t, r.ParseMs)
	assert.Positive(t, r.CopyMs)
	assert.Positive(t, r.Bytes)
	assert.Equal(t, r.Bytes, r.NewBytes)
	assert.GreaterOrEqual(t, r.UptimeMs, float64(time.Minute/time.Millisecond))

	for url, kind := range map[string]string{
		loadURL:                            "newest",
		loadURL + "?before=3":              "older",
		loadURL + "?around=u1":             "around",
		loadURL + "?after=" + first.Cursor: "resume",
		loadURL + "?after=zzz:0":           "resume", // another epoch: a snapshot, still a resume
	} {
		require.Equal(t, http.StatusOK, e.get(url).Code, url)
		r := recv(t, f.reads)
		assert.Equal(t, []string{kind, "hit", "ok"}, []string{r.Kind, r.Cache, r.Outcome}, url)
		assert.Zero(t, r.NewBytes, url)
		if url == loadURL+"?after="+first.Cursor {
			assert.Zero(t, r.Turns, url)
		}
	}
}

func TestLoadStats_TheFirstStreamFrame(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(3))
	srv := e.server()
	c := e.connect(srv, "")
	c.expect("conversation.snapshot")
	r := recv(t, f.reads)
	assert.Equal(t, []any{"stream", "first", "ok", int64(3)}, []any{r.Kind, r.Cache, r.Outcome, r.Turns})
	cursor := decode(t, e.get(loadURL)).Cursor
	recv(t, f.reads)
	e.connect(srv, "?after="+cursor).expect("conversation.changes")
	r = recv(t, f.reads)
	assert.Equal(t, []any{"stream", "hit", "ok", int64(0)}, []any{r.Kind, r.Cache, r.Outcome, r.Turns})
}

func TestLoadStats_FailuresAreErrors(t *testing.T) {
	e, f := loadEnv(t)
	require.Equal(t, http.StatusNotFound, e.get(loadURL).Code)
	assert.Equal(t, "error", recv(t, f.reads).Outcome)
	_, resp, err := e.dial(e.server(), "")
	require.Error(t, err)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
	r := recv(t, f.reads)
	assert.Equal(t, []string{"stream", "error"}, []string{r.Kind, r.Outcome})
	e.transcript(idleTurns(1))
	require.Equal(t, http.StatusNotFound, e.get(loadURL+"?around=nothing").Code)
	r = recv(t, f.reads)
	assert.Equal(t, []string{"around", "error"}, []string{r.Kind, r.Outcome})
}

func TestLoadStats_CancelledWhileWaitingForTheGate(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	entry, release, err := e.mod.cache.Acquire(t.Context(), sid)
	require.NoError(t, err)
	defer release()
	held, done := make(chan struct{}), make(chan struct{})
	go entry.Exclusive(context.Background(), func() error { close(held); <-done; return nil })
	defer close(done)
	recv(t, held)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	sig := newWaitSignal(ctx)
	answered := make(chan struct{})
	go func() { e.getCtx(sig, loadURL); close(answered) }()
	recv(t, sig.waiting)
	cancel()
	recv(t, answered)
	r := recv(t, f.reads)
	assert.Equal(t, "cancelled", r.Outcome)
	assert.Positive(t, r.GateMs)
}

func TestLoadStats_WaitingBehindAnotherReadIsGateTime(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	entered, block := make(chan struct{}), make(chan struct{})
	var once sync.Once
	e.owners.onCall = func() { once.Do(func() { close(entered); <-block }) }
	answered := make(chan struct{}, 2)
	go func() { e.get(loadURL); answered <- struct{}{} }()
	recv(t, entered)
	sig := newWaitSignal(t.Context())
	go func() { e.getCtx(sig, loadURL); answered <- struct{}{} }()
	recv(t, sig.waiting)
	<-time.After(50 * time.Millisecond)
	close(block)
	recv(t, answered)
	recv(t, answered)
	byCache := map[string]store.ConversationRead{}
	for range 2 {
		r := recv(t, f.reads)
		byCache[r.Cache] = r
	}
	second := byCache["hit"]
	assert.GreaterOrEqual(t, second.GateMs, 50.0)
	assert.Less(t, second.ParseMs, second.GateMs)
}

func TestLoadStats_BusyIsNotRecorded(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	e.mod.cache = convfeed.NewCache(convfeed.CacheOptions{Max: 1})
	_, release, err := e.mod.cache.Acquire(t.Context(), "other")
	require.NoError(t, err)
	require.Equal(t, http.StatusServiceUnavailable, e.get(loadURL).Code)
	release()
	require.Equal(t, http.StatusOK, e.get(loadURL).Code)
	r := recv(t, f.reads)
	assert.Equal(t, []string{"first", "ok"}, []string{r.Cache, r.Outcome})
	require.NoError(t, e.mod.Close())
	assert.Empty(t, f.reads)
}

func TestLoadStats_AStuckStoreDoesNotHoldReads(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	f.block = make(chan struct{})
	require.Equal(t, http.StatusOK, e.get(loadURL).Code)
	recv(t, f.entered) // the writer holds the first row
	for range loadQueue + 3 {
		require.Equal(t, http.StatusOK, e.get(loadURL).Code)
	}
	assert.Equal(t, int64(3), e.mod.loads.dropped.Load())
	close(f.block)
}

func TestLoadStats_CloseWritesWhatIsQueued(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	f.block = make(chan struct{})
	for range 11 {
		require.Equal(t, http.StatusOK, e.get(loadURL).Code)
	}
	close(f.block)
	require.NoError(t, e.mod.Close())
	assert.Len(t, f.reads, 11)
	require.Equal(t, http.StatusOK, e.get(loadURL).Code, "a read after Close still answers")
	assert.Equal(t, int64(1), e.mod.loads.dropped.Load())
}

func TestLoadStats_CloseGivesUpOnAStuckStore(t *testing.T) {
	e, f := loadEnv(t)
	e.transcript(idleTurns(1))
	f.block = make(chan struct{})
	defer close(f.block)
	require.Equal(t, http.StatusOK, e.get(loadURL).Code)
	recv(t, f.entered)
	start := time.Now()
	require.NoError(t, e.mod.Close())
	took := time.Since(start)
	assert.GreaterOrEqual(t, took, loadDrain)
	assert.Less(t, took, loadDrain+3*time.Second)
}

func TestLoadStats_CloseAndSendAtOnce(t *testing.T) {
	e, _ := loadEnv(t)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 200 {
				e.mod.loads.send(func(context.Context) error { return nil })
			}
		}()
	}
	require.NoError(t, e.mod.Close())
	wg.Wait()
	require.NoError(t, e.mod.Close())
}

func TestLoadStats_SameAnswerAndNoContentRecorded(t *testing.T) {
	const secret = "the-unique-message-text"
	rows := userRow("u1", 0, secret) + "\n"
	epoch := regexp.MustCompile(`"cursor":"[0-9a-z]+:`)
	plain, measured := newEnv(t), newEnv(t)
	f := newFakeLoads()
	measured.mod.WithLoadStore(f, time.Now())
	defer measured.mod.Close()
	plain.transcript(rows)
	measured.transcript(rows)
	a, b := plain.get(loadURL), measured.get(loadURL)
	require.Contains(t, a.Body.String(), secret)
	assert.Equal(t, epoch.ReplaceAllString(a.Body.String(), ""), epoch.ReplaceAllString(b.Body.String(), ""))
	r := fmt.Sprintf("%+v", recv(t, f.reads))
	for _, leak := range []string{secret, measured.home, ".jsonl", "/work/x"} {
		assert.False(t, strings.Contains(r, leak), "a record holds %q", leak)
	}
}
