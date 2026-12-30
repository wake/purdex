package conversation

import (
	"context"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
)

// failingResolve wraps the second provider's resolver: while a failure is stored, every resolve answers it.
type failingResolve struct {
	err   atomic.Pointer[error]
	calls atomic.Int32
}

func (f *failingResolve) set(err error) {
	if err == nil {
		f.err.Store(nil)
		return
	}
	f.err.Store(&err)
}

func failing(e *env) *failingResolve {
	f := &failingResolve{}
	p := e.mod.others["fake"]
	inner := p.resolve
	p.resolve = func(ctx context.Context, sid string) (convfeed.Source, error) {
		f.calls.Add(1)
		if err := f.err.Load(); err != nil {
			return convfeed.Source{}, *err
		}
		return inner(ctx, sid)
	}
	e.mod.others["fake"] = p
	return f
}

func TestUnsupportedFormat_EveryEntranceAnswersProviderUnsupported(t *testing.T) {
	e := newEnv(t)
	e.mod.searchSem = make(chan struct{}, maxSearches)
	addFake(t, e, nil)
	failing(e).set(convfeed.ErrUnsupportedFormat)
	for _, url := range []string{fakeURL, fakeURL + "/prompts", "/ws/conversations/fake/" + sid} {
		assert.Equal(t, "provider_unsupported", errCode(t, e.get(url), 404), url)
	}
	assert.Equal(t, "provider_unsupported", errCode(t, e.post(fakeURL+"/search", `{"q":"xx"}`), 404))
	_, err := e.mod.LastTurns(t.Context(), "fake", sid, 1)
	assert.ErrorIs(t, err, convfeed.ErrUnsupportedFormat)
	_, err = e.mod.TurnsFrom(t.Context(), "fake", sid, "")
	assert.ErrorIs(t, err, convfeed.ErrUnsupportedFormat)
}

func TestUnsupportedFormat_NoStaleCacheAndTheNewFileAnswersAfter(t *testing.T) {
	e := newEnv(t)
	f := addFake(t, e, nil)
	p := f.env.transcript(idleTurns(2))
	res := failing(e)
	assert.Equal(t, 2, decode(t, e.get(fakeURL)).Window.TotalTurns)
	res.set(convfeed.ErrUnsupportedFormat)
	assert.Equal(t, "provider_unsupported", errCode(t, e.get(fakeURL), 404))
	require.NoError(t, os.Remove(p))
	f.env.transcript(idleTurns(3))
	res.set(nil)
	assert.Equal(t, 3, decode(t, e.get(fakeURL)).Window.TotalTurns)
}

func TestUnsupportedFormat_WSClosesAConnectedStream(t *testing.T) {
	e, _ := wsEnv(t)
	f := addFake(t, e, nil)
	f.env.transcript(idleTurns(1))
	res := failing(e)
	c := e.connectFake()
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	res.set(convfeed.ErrUnsupportedFormat)
	assert.True(t, c.closed(5*time.Second), "the stream stayed open")
}

func TestUnsupportedFormat_WSStaysWhileTheFileIsMissing(t *testing.T) {
	e, _ := wsEnv(t)
	f := addFake(t, e, nil)
	p := f.env.transcript(idleTurns(1))
	res := failing(e)
	c := e.connectFake()
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	res.set(convfeed.ErrNotFound)
	from := res.calls.Load()
	settled(t, "the missing file is looked up again and again", func() bool { return res.calls.Load() >= from+3 })
	appendRows(t, p, userRow("u9", 90, "back again"))
	res.set(nil)
	assert.Contains(t, string(c.expect("conversation.changes").Value), "back again")
}
