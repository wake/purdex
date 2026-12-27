package teammod

import (
	"net/http"
	"testing"

	"github.com/wake/purdex/internal/team"
)

// P7-1a: a lead's relay of a member has no pool and no card. With unattended on, the stored quota rule on and the pool at 0 (the
// state that used to open a member_relay card), the op is requested at once; the pool is not touched.
func TestQuotaRetired_ALeadsRelayOfALocalMemberIsRequestedAtOnce(t *testing.T) {
	f := gateFixture(t, true, true, 0)
	f.streamOf()
	code, op, ae := f.createRelay(rid(600), "/tmp/10.sock", "_mem001")
	if code != http.StatusCreated || op.State != team.RelayRequested || op.RequestID != "" {
		t.Fatalf("relay: %d %+v %+v, want 201 requested", code, op, ae)
	}
	if f.rowCount("member_relay") != 0 || f.poolLeft("sid-1") != 0 {
		t.Fatalf("cards %d, pool %d: want 0, 0", f.rowCount("member_relay"), f.poolLeft("sid-1"))
	}
}

// The remote member's op is forwarded at once and its `relay` command is queued in the same create.
func TestQuotaRetired_ALeadsRelayOfARemoteMemberIsForwardedWithItsCommand(t *testing.T) {
	f, _ := fwdRelayFixture(t)
	f.unatt.set(true)
	f.qrule.set(true, nil)
	f.setPool("sid-1", 0)
	op := f.relayForwarded(fwdOp)
	if op.State != team.RelayForwarded || op.RequestID != "" {
		t.Fatalf("op = %+v, want forwarded", op)
	}
	if n := len(f.relayCommands()); n != 1 {
		t.Fatalf("%d relay commands, want 1", n)
	}
	if f.rowCount("member_relay") != 0 || f.poolLeft("sid-1") != 0 {
		t.Fatalf("cards %d, pool %d: want 0, 0", f.rowCount("member_relay"), f.poolLeft("sid-1"))
	}
}
