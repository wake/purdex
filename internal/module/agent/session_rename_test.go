package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strconv"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
)

// renameRig is two tmux sessions: $9 "work" (pane %5) and $10 "other" (pane %6, waiting). rename moves $9 to
// "renamed" and gives "work" to $10.
type renameRig struct {
	m             *Module
	sub           *core.EventSubscriber
	fake          *tmux.FakeExecutor
	sessions      *fakeSessionProvider
	code9, code10 string
}

func newRenameRig(t *testing.T) *renameRig {
	t.Helper()
	r := &renameRig{m: newLateHookModule(t)}
	var err error
	if r.code9, err = session.EncodeSessionID("$9"); err != nil {
		t.Fatal(err)
	}
	if r.code10, err = session.EncodeSessionID("$10"); err != nil {
		t.Fatal(err)
	}
	r.sub = wireBroadcastSubscriber(t, r.m)
	r.fake = r.m.core.Tmux.(*tmux.FakeExecutor)
	r.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{{Code: r.code9, Name: "work"}, {Code: r.code10, Name: "other"}}}
	r.m.sessions = r.sessions
	r.fake.SetPaneSessionName("%5", "work")
	r.fake.SetPaneSessionID("%5", "$9")
	r.fake.SetPaneSessionName("%6", "other")
	r.fake.SetPaneSessionID("%6", "$10")
	if _, err := r.m.frames.Upsert(store.Frame{PaneID: "%6", AgentType: "cc", PID: 600, PPID: 1, ProcessStartTime: "t600",
		Status: agentpkg.StatusWaiting, StartedAt: 20, LastSeenAt: 20, Verified: true}); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *renameRig) rename() {
	r.fake.SetPaneSessionName("%5", "renamed")
	r.fake.SetPaneSessionName("%6", "work")
	r.sessions.sessions = []session.SessionInfo{{Code: r.code9, Name: "renamed"}, {Code: r.code10, Name: "work"}}
}

func (r *renameRig) hook(t *testing.T, purdexName string) {
	postOK(t, r.m, `{"tmux_session":"work","tmux_session_id":"$9","tmux_pane_id":"%5","sender_pid":100,"sender_start_time":"t100","agent_type":"cc","purdex_name":"`+
		purdexName+`","raw_event":{"session_id":"s1","cwd":"/w"}}`)
}

// sentUnder drains the wire and returns the statuses broadcast under code.
func (r *renameRig) sentUnder(t *testing.T, code string) []string {
	t.Helper()
	var out []string
	for len(r.sub.SendCh()) > 0 {
		var env struct{ Session, Value string }
		var n agentpkg.NormalizedEvent
		if err := json.Unmarshal(<-r.sub.SendCh(), &env); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(env.Value), &n); err != nil {
			t.Fatal(err)
		}
		if env.Session == code {
			out = append(out, n.Status)
		}
	}
	return out
}

func wantOnlyIdle(t *testing.T, got []string) {
	t.Helper()
	if len(got) != 1 || got[0] != string(agentpkg.StatusIdle) {
		t.Fatalf("sent under $9's code: %q, want [idle] (waiting is session $10's light)", got)
	}
}

// #4448: a late hook's re-sent light must be $9's even when the name moves between the hook and the slot's read.
func TestSessionRename_ResendGoesByID(t *testing.T) {
	r := newRenameRig(t)
	g := gateVerification(t, "PdxPostToolUse")
	old := startHook(func() { r.hook(t, "PdxPostToolUse") })
	await(t, g.entered, "the older hook to be held")
	await(t, startHook(func() { r.hook(t, "PdxStop") }), "the newer hook")
	r.sentUnder(t, r.code9) // the Stop's own frame

	// The older hook lists twice: its own read, then the slot's. The name moves at the slot's.
	listings := 0
	r.fake.SetReadHook(func(_ context.Context, op tmux.ReadOp, _ string) error {
		if op == tmux.ReadListPanePlacements {
			if listings++; listings == 2 {
				r.rename()
			}
		}
		return nil
	})
	close(g.release)
	await(t, old, "the older hook to finish")
	if listings < 2 {
		t.Fatalf("the rename never happened (%d listings)", listings)
	}
	wantOnlyIdle(t, r.sentUnder(t, r.code9))
}

// #4448: the same for an ordinary hook whose name moves before it reaches the slot.
func TestSessionRename_HookGoesByID(t *testing.T) {
	r := newRenameRig(t)
	orig := verifyEventFn
	t.Cleanup(func() { verifyEventFn = orig })
	verifyEventFn = func(*Module, EventRequest) verifyDecision {
		r.rename()
		return verifyDecision{Accepted: true}
	}
	r.hook(t, "PdxStop")
	wantOnlyIdle(t, r.sentUnder(t, r.code9))
}

// idCountingTmux adds PaneSessionID to the calls batchCountingTmux counts.
type idCountingTmux struct {
	*batchCountingTmux
	ids int
}

func (c *idCountingTmux) PaneSessionID(ctx context.Context, target string) (string, error) {
	c.ids++
	return c.batchCountingTmux.PaneSessionID(ctx, target)
}

func (r *renameRig) counting() *idCountingTmux {
	c := &idCountingTmux{batchCountingTmux: &batchCountingTmux{FakeExecutor: r.fake}}
	r.m.tmux = c
	return c
}

// seedOthersState puts another session's memory under "work", which nothing of $9's may touch.
func (r *renameRig) seedOthersState() (check func(t *testing.T)) {
	refs := []agentpkg.SubagentRef{{ID: "tens"}}
	digest := lightsDigest{status: "waiting"}
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	r.m.currentStatus["work"] = agentpkg.StatusWaiting
	r.m.subagents["work"] = refs
	r.m.lastEmittedLights["work"] = digest
	return func(t *testing.T) {
		t.Helper()
		r.m.mu.Lock()
		defer r.m.mu.Unlock()
		if got := r.m.currentStatus["work"]; got != agentpkg.StatusWaiting {
			t.Errorf("currentStatus[work] = %q, want it untouched (waiting)", got)
		}
		if got := r.m.subagents["work"]; !reflect.DeepEqual(got, refs) {
			t.Errorf("subagents[work] = %+v, want them untouched", got)
		}
		if got := r.m.lastEmittedLights["work"]; got != digest {
			t.Errorf("lastEmittedLights[work] = %+v, want it untouched", got)
		}
	}
}

func (r *renameRig) emit(t *testing.T, name string) bool {
	t.Helper()
	return r.m.emitSession(kindHook, r.code9, name, plainBuild)
}

// The name has passed to $10: $9's light goes out by code, and $10's name-keyed memory is left alone.
func TestSessionRename_MovedNameWritesNoState(t *testing.T) {
	for _, c := range []struct {
		name, want string
		noFrame    bool
	}{
		{"with a frame", string(agentpkg.StatusIdle), false},
		{"without a frame", string(agentpkg.StatusClear), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newRenameRig(t)
			if c.noFrame {
				r.fake.SetPaneSessionID("%5", "$11") // $9 has no pane left, so no projection
			}
			r.rename()
			check := r.seedOthersState()
			if !r.emit(t, "work") {
				t.Fatal("nothing was sent")
			}
			if got := r.sentUnder(t, r.code9); len(got) != 1 || got[0] != c.want {
				t.Fatalf("sent %q, want [%s]", got, c.want)
			}
			check(t)
		})
	}
}

// The first hook under the new name meets a cached listing that still has the old one: the read lists again.
func TestSessionRename_NewNameRelistsAStaleListing(t *testing.T) {
	r := newRenameRig(t)
	r.m.paneSnapTTL = time.Minute
	tx := r.counting()
	if _, err := r.m.projectionForSession("work"); err != nil { // the cache now holds "work"
		t.Fatal(err)
	}
	r.rename()
	tx.reset()
	if !r.emit(t, "renamed") {
		t.Fatal("nothing was sent")
	}
	wantOnlyIdle(t, r.sentUnder(t, r.code9))
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if got := r.m.currentStatus["renamed"]; got != agentpkg.StatusIdle {
		t.Errorf("currentStatus[renamed] = %q, want idle", got)
	}
	if b, _, _ := tx.counts(); b != 1 {
		t.Errorf("%d listings, want the one forced re-list", b)
	}
}

// Without a usable listing the panes are asked for their id one by one.
func TestSessionRename_PerPaneID(t *testing.T) {
	for name, breakListing := range map[string]func(*tmux.FakeExecutor){
		"batch failed": func(f *tmux.FakeExecutor) { f.SetListPanePlacementsError(errors.New("tmux gone")) },
		"ambiguous panes": func(f *tmux.FakeExecutor) {
			f.SetPaneAmbiguous("%5", true)
			f.SetPaneAmbiguous("%6", true)
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRenameRig(t)
			r.rename()
			breakListing(r.fake)
			tx := r.counting()
			if !r.emit(t, "work") {
				t.Fatal("nothing was sent")
			}
			wantOnlyIdle(t, r.sentUnder(t, r.code9))
			if tx.ids != 2 {
				t.Errorf("PaneSessionID asked %d times, want once per pane", tx.ids)
			}
		})
	}
}

// More panes to ask than the cap: the read fails, so nothing is sent and nothing in memory moves.
func TestSessionRename_TooManyPanesToAskFailsTheRead(t *testing.T) {
	r := newRenameRig(t)
	for i := range maxSessionIDLookups {
		pane := "%" + strconv.Itoa(100+i)
		r.fake.SetPaneSessionID(pane, "$10")
		seedIdentityFrame(t, r.m, pane, "cc", 1000+i, "t", int64(30+i), "sid-"+strconv.Itoa(i), "/w")
	}
	r.fake.SetListPanePlacementsError(errors.New("tmux gone"))
	tx := r.counting()
	check := r.seedOthersState()
	if r.emit(t, "work") {
		t.Fatal("a read over the cap was sent")
	}
	if got := r.sentUnder(t, r.code9); len(got) != 0 {
		t.Errorf("sent %q, want nothing", got)
	}
	check(t)
	if tx.ids != maxSessionIDLookups {
		t.Errorf("PaneSessionID asked %d times, want exactly the cap %d (not a timeout)", tx.ids, maxSessionIDLookups)
	}
}

// A stale hook meets a cached listing that still gives $9 the old name: its resend must not write $9's state there.
func TestSessionRename_StaleHookWritesNoState(t *testing.T) {
	for name, staleProvider := range map[string]bool{"provider knows the rename": false, "provider still stale": true} {
		t.Run(name, func(t *testing.T) {
			r := newRenameRig(t)
			r.m.paneSnapTTL = time.Minute
			seedIdentityFrame(t, r.m, "%5", "cc", 100, "t100", 30, "s1", "/w")
			if _, err := r.m.projectionForSession("work"); err != nil { // the cache now holds "work"
				t.Fatal(err)
			}
			before := r.sessions.sessions
			r.rename()
			if staleProvider {
				r.sessions.sessions = before
			}
			check := r.seedOthersState()
			req := EventRequest{TmuxSession: "work", TmuxSessionID: "$9", TmuxPaneID: "%5", AgentType: "cc"}
			r.m.finishStaleHook(httptest.NewRecorder(), req, beginHookTrace(r.m.traceSink, req))
			wantOnlyIdle(t, r.sentUnder(t, r.code9))
			check(t)
		})
	}
}

// The forced re-list must not reuse the ids asked over the old listing: the pane may have changed session.
func TestSessionRename_RelistAsksPaneIDsAgain(t *testing.T) {
	r := newRenameRig(t)
	r.m.paneSnapTTL = time.Minute
	seedIdentityFrame(t, r.m, "%5", "cc", 100, "t100", 30, "s1", "/w")
	r.fake.SetPaneAmbiguous("%5", true)
	if _, err := r.m.projectionForSession("work"); err != nil { // the cache now holds "work"
		t.Fatal(err)
	}
	r.rename()
	relisted := false
	r.fake.SetReadHook(func(_ context.Context, op tmux.ReadOp, _ string) error {
		if op == tmux.ReadListPanePlacements {
			relisted = true
			r.fake.SetPaneSessionID("%5", "$10")
		}
		return nil
	})
	if !r.emit(t, "work") {
		t.Fatal("nothing was sent")
	}
	if !relisted {
		t.Fatal("the listing was never re-read")
	}
	if got := r.sentUnder(t, r.code9); len(got) != 1 || got[0] != string(agentpkg.StatusClear) {
		t.Fatalf("sent under $9's code: %q, want [clear] (%%5 is no longer $9's)", got)
	}
}

// A name that still is the session's costs what it did: one listing, or none from the cache.
func TestSessionRename_UnmovedNameCostsNoExtraCall(t *testing.T) {
	r := newRenameRig(t)
	tx := r.counting()
	want := func(batch int) {
		t.Helper()
		tx.reset()
		if !r.emit(t, "work") {
			t.Fatal("nothing was sent")
		}
		if b, pid, sess := tx.counts(); b != batch || pid != 0 || sess != 0 || tx.ids != 0 {
			t.Fatalf("calls batch=%d pid=%d name=%d id=%d, want %d/0/0/0", b, pid, sess, tx.ids, batch)
		}
	}
	want(1)
	r.m.paneSnapTTL = time.Minute
	want(1) // fills the cache
	want(0)
}

// The forced re-list of a moved name times out: that is the read's failure, not a reason to ask tmux again.
func TestSessionRename_FailedRelistFailsTheRead(t *testing.T) {
	r := newRenameRig(t)
	r.m.paneSnapTTL = time.Minute
	counted := &countingStuck{stuckFake: &stuckFake{FakeExecutor: r.fake}}
	r.m.tmux = counted
	if _, err := r.m.projectionForSession("work"); err != nil { // the cache now holds "work"
		t.Fatal(err)
	}
	r.rename()
	shortLookupBudget(t, 30*time.Millisecond)
	counted.stuck, counted.lists = true, 0
	check := r.seedOthersState()
	if r.emit(t, "renamed") {
		t.Fatal("a failed read was sent")
	}
	if got := r.sentUnder(t, r.code9); len(got) != 0 {
		t.Errorf("sent %q, want nothing", got)
	}
	check(t)
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if got, ok := r.m.currentStatus["renamed"]; ok {
		t.Errorf("currentStatus[renamed] = %q, want none", got)
	}
	if counted.lists != 1 {
		t.Errorf("%d listings, want the one forced re-list", counted.lists)
	}
}

type countingStuck struct {
	*stuckFake
	lists int
}

func (c *countingStuck) ListPanePlacements(ctx context.Context) (map[string]tmux.PanePlacement, error) {
	c.lists++
	return c.stuckFake.ListPanePlacements(ctx)
}

// The next hook under the new name, through HTTP: $9's light and "renamed" follow it; "work" is $10's and untouched.
func TestSessionRename_NextHookUnderTheNewName(t *testing.T) {
	r := newRenameRig(t)
	r.m.paneSnapTTL = time.Minute
	if _, err := r.m.projectionForSession("work"); err != nil { // the cache now holds "work"
		t.Fatal(err)
	}
	r.rename()
	check := r.seedOthersState()
	postOK(t, r.m, `{"tmux_session":"renamed","tmux_session_id":"$9","tmux_pane_id":"%5","sender_pid":100,"sender_start_time":"t100","agent_type":"cc","purdex_name":"PdxStop","raw_event":{"session_id":"s1","cwd":"/w"}}`)
	wantOnlyIdle(t, r.sentUnder(t, r.code9))
	check(t)
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if got := r.m.currentStatus["renamed"]; got != agentpkg.StatusIdle {
		t.Errorf("currentStatus[renamed] = %q, want idle", got)
	}
}
