package agent

import (
	"context"
	"testing"
	"time"

	agentpkg "github.com/wake/purdex/internal/agent"
	"github.com/wake/purdex/internal/modevents"
	"github.com/wake/purdex/internal/store"
)

// A Claude Code pane and a Codex pane of one tmux session report the same session id: each query sees its own kind.
func TestOwnersOfAKind_SameSessionIDInTwoPanes(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	fake.AddSession("work", "/w")
	attachPane(fake, "%5", "$0", "200")
	attachPane(fake, "%6", "$0", "300")
	cc := seedIdentityFrame(t, m, "%5", "cc", 100, "t100", 99, "sess-1", "/w")
	codex := seedIdentityFrame(t, m, "%6", "codex", 101, "t101", 42, "sess-1", "/w")
	for _, f := range []store.Frame{cc, codex} {
		if _, err := m.frames.Upsert(withStatus(f, agentpkg.StatusRunning)); err != nil {
			t.Fatal(err)
		}
	}
	withProcessTree(t, map[int]int{100: 200, 200: 1, 101: 300, 300: 1})
	withLivePids(t, map[int]string{100: "t100", 101: "t101"})

	// the mod says idle (after an abort): laid over Claude Code's light only
	now := time.Now()
	m.modNow = func() time.Time { return now }
	m.modOverlayOn.Store(true)
	feedMod(m, "stream-kinds",
		modEv("sess-1", modevents.TypeSessionStart, `{"cwd":"/w","surface":"terminal"}`),
		modEv("sess-1", modevents.TypeTurnStart, `{"turn_id":"t1"}`),
		modEv("sess-1", modevents.TypeTurnComplete, `{"turn_id":"t1","reason":"aborted","aborted":true}`),
	)

	for _, c := range []struct{ kind, pane, frame, other, status string }{
		{"cc", "%5", cc.FrameID, codex.FrameID, "idle"},
		{"codex", "%6", codex.FrameID, cc.FrameID, "running"},
	} {
		got, err := m.ConfirmedOwnersOf(context.Background(), c.kind, "sess-1")
		if err != nil || len(got) != 1 || got[0].TmuxPaneID != c.pane || got[0].Status != c.status {
			t.Errorf("%s: owners %+v err %v, want %s %s", c.kind, got, err, c.pane, c.status)
		} else if got[0].FrameID != c.frame || got[0].AgentType != c.kind {
			t.Errorf("%s: owner is frame %q of %q, want %q", c.kind, got[0].FrameID, got[0].AgentType, c.frame)
		}
		if st, ok := m.LightStatusOf(c.kind, "sess-1", c.frame); !ok || st != c.status {
			t.Errorf("%s: light %q %v, want %s", c.kind, st, ok, c.status)
		}
		if st, ok := m.LightStatusOf(c.kind, "sess-1", c.other); ok {
			t.Errorf("%s: light %q for the other kind's frame", c.kind, st)
		}
	}
	if got, err := m.ConfirmedOwners(context.Background(), "sess-1"); err != nil || len(got) != 1 || got[0].FrameID != cc.FrameID {
		t.Errorf("ConfirmedOwners: %+v err %v, want the cc frame only", got, err)
	}
}

// Two roots of different kinds in one pane: the newer one of the other kind does not stand in.
func TestOwnersOfAKind_TwoRootsInOnePane(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	fake.AddSession("work", "/w")
	attachPane(fake, "%5", "$0", "200")
	seedIdentityFrame(t, m, "%5", "cc", 100, "t100", 99, "sess-1", "/w")
	seedIdentityFrame(t, m, "%5", "codex", 101, "t101", 42, "sess-1", "/w")
	withProcessTree(t, map[int]int{100: 200, 101: 200, 200: 1})
	withLivePids(t, map[int]string{100: "t100", 101: "t101"})

	got, err := m.ConfirmedOwnersOf(context.Background(), "codex", "sess-1")
	if err != nil || len(got) != 1 || got[0].AgentType != "codex" {
		t.Fatalf("got %+v err %v, want the codex root", got, err)
	}
}

// A Codex that Claude Code started in its pane is not the pane's owner.
func TestOwnersOfAKind_CodexUnderClaudeHasNoOwner(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	fake.AddSession("work", "/w")
	attachPane(fake, "%5", "$0", "200")
	seedIdentityFrame(t, m, "%5", "cc", 100, "t100", 42, "sess-1", "/w")
	seedIdentityFrame(t, m, "%5", "codex", 101, "t101", 99, "sess-2", "/w")
	withProcessTree(t, map[int]int{101: 100, 100: 200, 200: 1})
	withLivePids(t, map[int]string{100: "t100", 101: "t101"})

	if got, err := m.ConfirmedOwnersOf(context.Background(), "codex", "sess-2"); err != nil || got != nil {
		t.Fatalf("got %+v err %v, want nobody", got, err)
	}
}

// No live frame of the kind asked about: tmux is not asked at all.
func TestOwnersOfAKind_OtherKindOnlyNeverAsksTmux(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	m.tmux = &failingListExecutor{FakeExecutor: fake, failFrom: 1}
	seedIdentityFrame(t, m, "%5", "codex", 100, "t100", 42, "sess-1", "/w")
	withLivePids(t, map[int]string{100: "t100"})

	if got, err := m.ConfirmedOwners(context.Background(), "sess-1"); err != nil || got != nil {
		t.Fatalf("got %+v err %v, want nobody and no error", got, err)
	}
}
