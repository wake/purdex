package conversation

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
)

// lookupProbe counts a follower's polls (each asks for the capabilities once) and lookups, and breaks what was found.
type lookupProbe struct {
	ticks, lookups, failed atomic.Int64
	askedAt                atomic.Int64 // the poll of the latest lookup
	found, brokenBelow     atomic.Int64 // sources are numbered; reading the size of one below brokenBelow fails
	followerBlind          atomic.Bool  // the follower finds nothing; an HTTP read still does
	env                    *env
	fake                   *fakeProvider
}

type httpRead struct{} // marks the context of httpGet: the provider's resolve is shared with the follower

func (p *lookupProbe) httpGet(t *testing.T) string {
	t.Helper()
	w := httptest.NewRecorder()
	ctx := context.WithValue(context.Background(), httpRead{}, true)
	p.env.mux.ServeHTTP(w, httptest.NewRequest("GET", fakeURL, nil).WithContext(ctx))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	return w.Body.String()
}

type breakableFile struct {
	convfeed.File
	n     int64
	probe *lookupProbe
}

func (f breakableFile) Size() (int64, error) {
	if f.n < f.probe.brokenBelow.Load() {
		return 0, errors.New("unreadable")
	}
	return f.File.Size()
}

// probedStream is an open stream of the fake provider (no light, so every poll is a full pass) and its file.
func probedStream(t *testing.T, reresolve time.Duration) (*lookupProbe, *wsClient, string) {
	t.Helper()
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve = reresolve
	f := addFake(t, e, nil)
	path := f.env.transcript(idleTurns(2))
	probe := &lookupProbe{env: e, fake: f}
	p := e.mod.others["fake"]
	resolve, caps := p.resolve, p.capabilities
	p.capabilities = func(sid, backend string, live bool) *convmodel.Capabilities {
		probe.ticks.Add(1)
		return caps(sid, backend, live)
	}
	p.resolve = func(ctx context.Context, sid string) (convfeed.Source, error) {
		probe.askedAt.Store(probe.ticks.Load()) // before the count: a test that saw the count reads this lookup's poll
		probe.lookups.Add(1)
		var src convfeed.Source
		err := error(convfeed.ErrNotFound)
		if !probe.followerBlind.Load() || ctx.Value(httpRead{}) != nil {
			src, err = resolve(ctx, sid)
		}
		if err != nil {
			probe.failed.Add(1)
			return src, err
		}
		src.File = breakableFile{src.File, probe.found.Add(1), probe}
		return src, nil
	}
	e.mod.others["fake"] = p
	c := e.connectFake()
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	return probe, c, path
}

// A lookup that gives nothing to read is not repeated on every poll (#4424).
func TestLookupWait_AFailingLookupIsNotRepeatedOnEveryPoll(t *testing.T) {
	for name, gone := range map[string]bool{"the file is gone": true, "what is found cannot be read": false} {
		t.Run(name, func(t *testing.T) {
			probe, _, path := probedStream(t, time.Hour)
			settled(t, "the follower has looked the file up", func() bool { return probe.lookups.Load() >= 2 })
			before, failed := probe.lookups.Load(), probe.failed.Load()
			if gone {
				require.NoError(t, os.Remove(path))
			}
			probe.brokenBelow.Store(math.MaxInt64) // the held file stays readable after a remove: the follower must let go of it
			if gone {
				settled(t, "a lookup fails", func() bool { return probe.failed.Load() > failed })
			} else {
				settled(t, "it looks again", func() bool { return probe.lookups.Load() > before })
			}
			start := time.Now() // before the count is read: every lookup counted falls inside the measured time
			n, ticks := probe.lookups.Load(), probe.ticks.Load()
			settled(t, "50 polls", func() bool { return probe.ticks.Load() >= ticks+50 })
			got := probe.lookups.Load() - n
			if most := int64(time.Since(start)/time.Second) + 1; got > most {
				t.Fatalf("%d lookups during 50 polls, want at most %d", got, most)
			}
		})
	}
}

// The stream recovers by itself once the file is back: nothing is read over HTTP to prompt it.
func TestLookupWait_TheStreamRecoversWhenTheFileIsBack(t *testing.T) {
	probe, c, path := probedStream(t, 20*time.Millisecond)
	require.NoError(t, os.Remove(path))
	settled(t, "lookups go on failing", func() bool { return probe.failed.Load() >= 3 }) // past the cap, still looking
	require.NoError(t, os.WriteFile(path, []byte(userRow("u9", 10, "back again")+"\n"), 0o644))
	for !strings.Contains(string(c.read().Value), "back again") {
	}
}

// A file held from before that can no longer be read is looked up again on the next poll, with no wait.
func TestLookupWait_AHeldFileThatFailsIsLookedUpOnTheNextPoll(t *testing.T) {
	probe, c, path := probedStream(t, time.Hour) // no periodic lookup can do it
	appendRows(t, path, userRow("u4", 8, "held"))
	c.expect("conversation.changes")
	before := probe.lookups.Load()
	probe.brokenBelow.Store(probe.found.Load() + 1)
	ticks := probe.ticks.Load() // read after the break: polls that passed before it are no wait
	settled(t, "it looks again", func() bool { return probe.lookups.Load() > before })
	if waited := probe.askedAt.Load() - ticks; waited > 2 {
		t.Fatalf("looked again %d polls later", waited)
	}
	appendRows(t, path, userRow("u5", 9, "recovered"))
	for !strings.Contains(string(c.read().Value), "recovered") {
	}
}

// waiting is an open stream whose follower has let go of its file, failed to find it again and now waits (1 s at first).
func waiting(t *testing.T) (*lookupProbe, *wsClient, string) {
	t.Helper()
	probe, c, path := probedStream(t, time.Hour)
	appendRows(t, path, userRow("u4", 8, "held"))
	c.expect("conversation.changes")
	probe.followerBlind.Store(true)
	probe.brokenBelow.Store(probe.found.Load() + 1)
	settled(t, "the follower's lookup fails", func() bool { return probe.failed.Load() > 0 })
	return probe, c, path
}

// What another reader brings into the shared entry while the follower waits is sent to it all the same.
func TestLookupWait_WhatOthersReadIsSentWhileWaiting(t *testing.T) {
	probe, c, path := waiting(t)
	appendRows(t, path, userRow("u5", 9, "read over HTTP"))
	require.Contains(t, probe.httpGet(t), "read over HTTP")
	require.NoError(t, os.Remove(path)) // the follower, blind anyway, has nothing to find
	for !strings.Contains(string(c.read().Value), "read over HTTP") {
	}
}

// An entry emptied by a read that did not finish is not sent: the follower would replace what the client shows with nothing.
func TestLookupWait_AnEmptiedEntryIsNotSentWhileWaiting(t *testing.T) {
	probe, c, _ := waiting(t)
	ctx := context.WithValue(context.Background(), httpRead{}, true)
	p, _ := probe.env.mod.provider("fake")
	entry, release, err := p.cache.Acquire(ctx, sid)
	require.NoError(t, err)
	defer release()
	require.NoError(t, entry.Exclusive(ctx, func() error {
		src, err := p.resolve(ctx, sid)
		require.NoError(t, err)
		defer src.Closer.Close()
		src.Identity = "another file"
		src.Earlier = func(context.Context) ([]convfeed.Segment, error) { // one earlier file that cannot be read
			return []convfeed.Segment{{File: breakableFile{src.File, 0, probe}, Closer: io.NopCloser(nil)}}, nil
		}
		_, err = entry.Refresh(ctx, src)
		require.Error(t, err)
		return nil
	}))
	require.Empty(t, entry.Identity())
	ticks := probe.ticks.Load()
	settled(t, "polls pass over the empty entry", func() bool { return probe.ticks.Load() >= ticks+3 })
	probe.fake.setSend("changed") // a frame that is due: anything sent for the entry would have come before it
	c.expect("conversation.capabilities")
}
