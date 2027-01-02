package conversation

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/promptq"
)

// Two Claude Code conversations in one tmux session (#4635, spec docs/specs/2027-01-02-two-claudes-owner-spec.md): A is tOwner
// (the env's conversation, with the transcript and the mod); B is another one whose hooks are newer.

var ownerB = agent.PaneOwner{SessionID: otherSID, FrameID: "f2", TmuxPaneID: "%6", AgentType: "cc", Status: "idle", PID: 200}

// tList answers `first` once, then `then` for ever (what changed while the request waited for the locks).
type tList struct {
	mu          sync.Mutex
	first, then []agent.PaneOwner
	n           int
}

func (l *tList) SessionOwners(context.Context, string) ([]agent.PaneOwner, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n++
	if l.n == 1 {
		return l.first, nil
	}
	return l.then, nil
}

func owners(o ...agent.PaneOwner) []agent.PaneOwner { return o }

func lists(first, then []agent.PaneOwner) *tList { return &tList{first: first, then: then} }

// ownerRoute is one of the typed routes, ready to send to conversation A.
type ownerRoute struct {
	name    string
	unnamed bool // the route takes a request that names no conversation
	env     func(t *testing.T) *tenv
	ok      func(t *testing.T, w *httptest.ResponseRecorder)
}

func submitEnv(t *testing.T) *tenv { return newTEnv(t) }

func queuedEnv(t *testing.T) *tenv {
	re := newRecallEnv(t, queueRow("enqueue", "a"))
	re.popped = "a"
	return re.tenv
}

var ownerRoutes = []ownerRoute{
	{"submit", true, submitEnv, func(t *testing.T, w *httptest.ResponseRecorder) { answer(t, w, 200, "handed", "fill", "") }},
	{"submit-reset", false, submitEnv, func(t *testing.T, w *httptest.ResponseRecorder) { answer(t, w, 200, "handed", "fill", "") }},
	{"send-now", true, queuedEnv, func(t *testing.T, w *httptest.ResponseRecorder) { sentNow(t, w) }},
	{"recall", true, queuedEnv, func(t *testing.T, w *httptest.ResponseRecorder) {
		var a struct{ Text string }
		_ = json.Unmarshal(w.Body.Bytes(), &a)
		if w.Code != 200 || a.Text != "a" {
			t.Fatalf("got %d %s", w.Code, w.Body.String())
		}
	}},
}

// call posts to the route, naming the conversation when named is not empty.
func (te *tenv) call(route, id, named string) *httptest.ResponseRecorder {
	req := map[string]string{"client_msg_id": id, "expected_tmux_instance": tInst}
	if route == "submit" || route == "submit-reset" {
		req["text"] = "x"
	}
	if named != "" {
		req["expected_session_id"] = named
	}
	b, _ := json.Marshal(req)
	return te.post("/api/sessions/"+tCode+"/"+route, string(b))
}

// untouched: no key, and nothing asked of the mod.
func (te *tenv) untouched(t *testing.T) {
	t.Helper()
	te.fm.mu.Lock()
	jobs := len(te.fm.jobs)
	te.fm.mu.Unlock()
	if te.keys.n() != 0 || jobs != 0 {
		t.Fatalf("keys=%+v mod jobs=%d, want nothing", te.keys.calls, jobs)
	}
}

func forRoutes(t *testing.T, f func(t *testing.T, r ownerRoute, te *tenv)) {
	t.Helper()
	for _, r := range ownerRoutes {
		t.Run(r.name, func(t *testing.T) { f(t, r, r.env(t)) })
	}
}

func TestNamedOwner_TheNamedOneGetsTheKeysThoughAnotherIsNewer(t *testing.T) {
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		te.mod.td.owners = lists(owners(ownerB, tOwner), owners(ownerB, tOwner))
		r.ok(t, te.call(r.name, "n1", sid))
		for _, k := range te.keys.calls {
			if k.pane != "%5" {
				t.Fatalf("keys = %+v, want pane %%5", te.keys.calls)
			}
		}
		if te.keys.n() == 0 {
			t.Fatal("no keys")
		}
	})
}

// Unnamed is today's rule: the newest. B has no mod here, so a route that needs one refuses, which says B was chosen.
func TestNamedOwner_UnnamedStillTakesTheNewest(t *testing.T) {
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		if !r.unnamed {
			return
		}
		te.mod.td.owners = lists(owners(ownerB, tOwner), owners(ownerB, tOwner))
		te.panes.panes = owners(ownerB)
		if r.name != "submit" {
			answer(t, te.call(r.name, "n2", ""), 409, "refused", "", "no_owner")
			te.untouched(t)
			return
		}
		te.mod.tune.keysAfter, te.mod.tune.keysSettle = time.Millisecond, time.Millisecond
		eventually(t, "B counts as ownerless", func() bool { return te.q.NoOwnerFor(otherSID) >= time.Millisecond })
		answer(t, te.call(r.name, "n2", ""), 200, "handed", "keys", "")
		for _, k := range te.keys.calls {
			if k.pane != "%6" {
				t.Fatalf("keys = %+v, want pane %%6", te.keys.calls)
			}
		}
	})
}

func TestNamedOwner_NotThereIsOwnerChanged(t *testing.T) {
	codexA := tOwner
	codexA.AgentType = "codex"
	for name, list := range map[string][]agent.PaneOwner{"only another": owners(ownerB), "no agent": nil, "named is not claude": owners(codexA, ownerB)} {
		t.Run(name, func(t *testing.T) {
			forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
				te.mod.td.owners = lists(list, list)
				answer(t, te.call(r.name, "n3", sid), 409, "refused", "", "owner_changed")
				te.untouched(t)
			})
		})
	}
}

func TestNamedOwner_AnotherBecomingNewestWhileWaiting(t *testing.T) {
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		te.mod.td.owners = lists(owners(tOwner, ownerB), owners(ownerB, tOwner))
		r.ok(t, te.call(r.name, "n4", sid))
		if !r.unnamed {
			return
		}
		te2 := r.env(t)
		te2.mod.td.owners = lists(owners(tOwner, ownerB), owners(ownerB, tOwner))
		answer(t, te2.call(r.name, "n4", ""), 409, "refused", "", "owner_changed")
		te2.untouched(t)
	})
}

func TestNamedOwner_MovedOrGoneWhileWaiting(t *testing.T) {
	moved := tOwner
	moved.TmuxPaneID = "%7"
	for name, then := range map[string][]agent.PaneOwner{"moved": owners(ownerB, moved), "gone": owners(ownerB)} {
		t.Run(name, func(t *testing.T) {
			forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
				te.mod.td.owners = lists(owners(ownerB, tOwner), then)
				answer(t, te.call(r.name, "n5", sid), 409, "refused", "", "owner_changed")
				te.untouched(t)
			})
		})
	}
}

// A suspended Claude does not answer its mod's jobs: no key goes out, whichever route asked.
func TestNamedOwner_ASilentModGetsNoKeys(t *testing.T) {
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		te.mod.td.owners = lists(owners(ownerB, tOwner), owners(ownerB, tOwner))
		te.q.Wait = 50 * time.Millisecond
		te.fm.onFill = func(promptq.Job) (promptq.Outcome, bool) { return promptq.Outcome{}, false }
		te.fm.onJob = func(promptq.Job) promptq.Outcome { return promptq.Outcome{Status: promptq.Dropped} }
		if w := te.call(r.name, "n6", sid); te.keys.n() != 0 {
			t.Fatalf("keys = %+v (%s)", te.keys.calls, w.Body.String())
		}
	})
}

// Newest is Codex: naming the Claude reaches it, naming nothing is today's not_claude.
func TestNamedOwner_ANewerCodexDoesNotHideTheNamedClaude(t *testing.T) {
	codexB := ownerB
	codexB.AgentType = "codex"
	forRoutes(t, func(t *testing.T, r ownerRoute, te *tenv) {
		te.mod.td.owners = lists(owners(codexB, tOwner), owners(codexB, tOwner))
		r.ok(t, te.call(r.name, "n7", sid))
		if r.unnamed {
			answer(t, te.call(r.name, "n8", ""), 409, "refused", "", "not_claude")
		}
	})
}

func TestNamedOwner_RecallChecksTheSessionIDsShape(t *testing.T) {
	te := queuedEnv(t)
	errOf(t, te.call("recall", "n9", "nope"), 400, "bad_expected_session_id")
	te.untouched(t)
}
