package peers

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/middleware"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/execpeers"
)

// While the executions cannot be listed (#4738), a running worker looks like
// any other process. Nothing may be written to one that may be a worker, and
// every refusal is "retry", never a verdict.

// unlistedEnv is a host whose execution list fails, with one more live session
// registered under entrypoint ("" leaves the field out).
func unlistedEnv(t *testing.T, entrypoint string) (*sendEnv, *fakeExecPeers, *localPeer, ipeers.SendRequest) {
	t.Helper()
	s := newSendEnv(t, envOpts{})
	p := s.addLocalPeer(localPeerName, localPeerSessionID, localPeerPID)
	s.registerWithEntrypoint(p, entrypoint)
	f := &fakeExecPeers{err: errors.New("the list timed out")}
	s.withExecutions(f)
	return s, f, p, ipeers.SendRequest{To: localAlias + "/" + ipeers.RefID(localPeerSessionID), Text: "made-up text", OriginInbox: s.targetSock}
}

func (s *sendEnv) registerWithEntrypoint(p *localPeer, entrypoint string) {
	field := ""
	if entrypoint != "" {
		field = `,"kind":"interactive","entrypoint":"` + entrypoint + `"`
	}
	pid := strconv.Itoa(localPeerPID)
	writeRegistryFixture(s.t, s.regDir, pid+".json", `{"pid":`+pid+`,"sessionId":"`+localPeerSessionID+`","cwd":"/w2","procStart":"`+targetProcStart+
		`","version":"2.1.270","messagingSocketPath":"`+p.sock+`","name":"`+localPeerName+`","status":"idle"`+field+`}`)
}

func TestSend_PossibleWorkerIsNotWrittenToWhileUnlisted(t *testing.T) {
	for _, entrypoint := range []string{"sdk-cli", ""} {
		t.Run("entrypoint "+entrypoint, func(t *testing.T) {
			s, f, p, req := unlistedEnv(t, entrypoint)
			rr := s.send(adminCtx(), req)
			if got := decodeAPIError(t, rr); rr.Code != http.StatusServiceUnavailable || got.Error != ipeers.ErrNotReady || !strings.HasPrefix(got.Detail, ipeers.ReasonExecutionsUnavailable) {
				t.Errorf("send = %d %+v, want 503 not_ready", rr.Code, got)
			}
			p.assertNoLine()

			f.err = nil // the list is back, and the process is no worker
			s.sendOK(req)
			p.recvLine()
		})
	}
	t.Run("a terminal", func(t *testing.T) {
		s, _, p, req := unlistedEnv(t, "cli")
		s.sendOK(req)
		p.recvLine()
	})
}

// The same process can still send: it is who it says it is, worker or not.
func TestSend_PossibleWorkerIsStillAnOriginWhileUnlisted(t *testing.T) {
	s, _, p, _ := unlistedEnv(t, "cli")
	s.sendOK(s.localSendReq()) // the env's own session has no entrypoint
	p.recvLine()
}

// target_gone would have the other host reap the sender's helper.
func TestDeliver_PossibleWorkerIsNotReadyWhileUnlisted(t *testing.T) {
	s, _, _, _ := unlistedEnv(t, "cli")
	ctx := middleware.WithPrincipal(context.Background(), middleware.Principal{Kind: middleware.PrincipalHost, Alias: remoteAlias, HostID: remoteHostID})
	rr := s.post(ctx, s.request())
	if got := decodeAPIError(t, rr); rr.Code != http.StatusServiceUnavailable || got.Error != ipeers.ErrNotReady {
		t.Errorf("deliver = %d %+v, want 503 not_ready", rr.Code, got)
	}
	s.assertNoLine()
}

func TestReply_PossibleWorkerIsNotReadyWhileUnlisted(t *testing.T) {
	r := newReplyEnv(t, envOpts{})
	r.m.core.Registry.Register(execpeers.RegistryKey, &fakeExecPeers{err: errors.New("the list timed out")})
	r.reply(r.wrapped(ipeers.ModePrompting, "", "PONG"))
	r.assertDropped(ipeers.ErrNotReady, "")
	if r.helperMapLen() == 0 {
		t.Error("the helper was reaped")
	}
}

// Another process of the same conversation does not turn "retry" into a
// verdict, whichever row comes first.
func TestFindTarget_TheNamedProcessDecides(t *testing.T) {
	row := func(pid int, reason string) ipeers.PeerRecord {
		return ipeers.PeerRecord{RowKind: "entry", Deliverable: reason == "", Reason: reason,
			Agent: &ipeers.AgentInfo{Type: "cc", SessionID: execSessionID, PID: pid, ProcStart: "s", Inbox: "/x.sock"}}
	}
	worker, other := row(7, ipeers.ReasonExecutionsUnavailable), row(8, "")
	for _, rows := range [][]ipeers.PeerRecord{{worker, other}, {other, worker}} {
		rec, detail := findTarget(rows, ipeers.WireTo{AgentSessionID: execSessionID, PID: 7, ProcStart: "s"})
		if rec.Reason != ipeers.ReasonExecutionsUnavailable || detail == "" {
			t.Errorf("findTarget = %+v, %q, want the named process's own refusal", rec, detail)
		}
	}
}
