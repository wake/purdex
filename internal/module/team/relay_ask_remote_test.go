package teammod

import (
	"strings"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

const askFactUUID = "a2222222-2222-4222-8222-222222222222"

// remoteAskFixture is M's side: a remote member of host-L whose capabilities announce relay_ask, a facts pump nobody runs.
func remoteAskFixture(t *testing.T, kinds ...string) (*fixture, *fakeHostCaller) {
	t.Helper()
	f := newFixture(t)
	if len(kinds) == 0 {
		kinds = []string{team.FactEnded, team.FactRelayAsk}
	}
	fc := &fakeHostCaller{caps: map[string]ipeers.TeamCaps{"host-L": {FactKinds: kinds}}, script: doneFor("host-L")}
	f.m.cmdCaller = fc
	f.m.factPump = newOutboxPump("facts", fc, f.m.newFactOutbox(), f.m.now, f.m.logf, f.m.stopCtx, &f.m.sweepWG)
	seedRemote(t, f.m.store, "mk-1", "sid-1", f.clock.Load())
	return f, fc
}

func relayAskFact(id, mk, ask string, pct, expiresInS int) team.TeamFact {
	return team.TeamFact{ID: id, Kind: team.FactRelayAsk, ToHostID: "h:1", TeamID: uid(1), MK: mk, AskID: ask, UsedPct: pct, Window: 200000, ExpiresInS: expiresInS}
}

func leadAskFixture(t *testing.T) (*fixture, *fakeHostCaller) {
	t.Helper()
	f, fc := factsFixture(t)
	f.setLeadHost(true)
	fc.aliases = map[string]string{"lead": "lead:1"}
	f.m.cmdCaller = fc
	f.approveLead(uid(1))
	f.remoteRow("abc12", "lead:1", "mk1", rowActive)
	return f, fc
}

// A `relay_ask` fact left in the facts queue by an older daemon is never sent: the pump drops it and the `ended` fact queued
// behind it still goes. Whether the lead host announces the kind or not.

// queueLeftoverAsk writes a relay_ask fact for host-L ahead of an ended one, as an older daemon would have left them.
func queueLeftoverAsk(t *testing.T, f *fixture, announced bool, fc *fakeHostCaller) {
	t.Helper()
	kinds := []string{team.FactEnded}
	if announced {
		kinds = append(kinds, team.FactRelayAsk)
	}
	fc.caps["host-L"] = ipeers.TeamCaps{FactKinds: kinds}
	fc.script = doneFor("host-L")
	seedRemote(t, f.m.store, "mk-1", "sid-1", f.clock.Load())
	ask := team.TeamFact{ID: askFactUUID, Kind: team.FactRelayAsk, ToHostID: "host-L", TeamID: "team-L", MK: "mk-1", AskID: rid(700), UsedPct: 71, Window: 1000000, ExpiresInS: team.RelayAskHoldS}
	if err := writeFactIn(f.m.store.db, ask, f.clock.Load()); err != nil {
		t.Fatal(err)
	}
	if gone, err := f.m.store.MarkRemoteMemberGone("mk-1", "sid-1", "fact-ended", f.clock.Load()); err != nil || !gone {
		t.Fatalf("queue ended: gone=%v err=%v", gone, err)
	}
}

func TestRemoteAskPump_ALeftoverRelayAskIsDroppedAndEndedStillGoes(t *testing.T) {
	for _, announced := range []bool{true, false} {
		f, fc := factsFixture(t)
		queueLeftoverAsk(t, f, announced, fc)
		f.m.factPump.drain("host-L")
		calls := fc.sent()
		if len(calls) != 1 || !strings.Contains(string(calls[0].Body), `"kind":"`+team.FactEnded+`"`) {
			t.Fatalf("announced=%v: calls = %+v, want only the ended fact", announced, calls)
		}
		if st := f.factState(askFactUUID).State; st != factDropped {
			t.Fatalf("announced=%v: relay_ask state = %s, want dropped", announced, st)
		}
		if st := f.factState("fact-ended").State; st != factDone {
			t.Fatalf("announced=%v: ended state = %s, want done", announced, st)
		}
	}
}

// D8: relay_ask is dropped, not held, when the lead host's capabilities lack it, so it never holds the host's FIFO (4c: a leftover
// ask is dropped whatever the host announces). Mutation: not in dropIfUnannounced -> held (red).
func TestRemoteAskPump_ADowngradedLeadHostNeverHoldsTheQueue(t *testing.T) {
	f, fc := factsFixture(t)
	queueLeftoverAsk(t, f, false, fc)
	now := f.clock.Load()
	if _, err := f.m.store.db.Exec(`INSERT INTO relay_asks (id, team_id, spawn_op, session_id, used_pct, window, state, created_at, expires_at)
		VALUES (?, 'team-L', 'mk-1', 'sid-1', 71, 1000000, 'open', ?, ?)`, rid(700), now, now+team.RelayAskHoldS*1000); err != nil {
		t.Fatal(err)
	}
	f.m.factPump.drain("host-L")
	if st := f.factState(askFactUUID).State; st != factDropped {
		t.Fatalf("relay_ask state = %s, want dropped", st)
	}
	if st := f.factState("fact-ended").State; st != factDone {
		t.Fatalf("ended state = %s, want done", st)
	}
	if !dropIfUnannounced(team.FactRelayAsk) {
		t.Fatal("relay_ask is not a drop-if-unannounced kind")
	}
}
