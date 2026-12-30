package conversation

import (
	"context"
	"errors"
	"math"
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
	probe := &lookupProbe{}
	p := e.mod.others["fake"]
	resolve, caps := p.resolve, p.capabilities
	p.capabilities = func(sid, backend string, live bool) *convmodel.Capabilities {
		probe.ticks.Add(1)
		return caps(sid, backend, live)
	}
	p.resolve = func(ctx context.Context, sid string) (convfeed.Source, error) {
		probe.askedAt.Store(probe.ticks.Load()) // before the count: a test that saw the count reads this lookup's poll
		probe.lookups.Add(1)
		src, err := resolve(ctx, sid)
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
			before := probe.lookups.Load()
			if gone {
				require.NoError(t, os.Remove(path))
			} else {
				probe.brokenBelow.Store(math.MaxInt64)
			}
			settled(t, "it looks again", func() bool { return probe.lookups.Load() > before })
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
	settled(t, "a lookup fails", func() bool { return probe.failed.Load() > 0 })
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
