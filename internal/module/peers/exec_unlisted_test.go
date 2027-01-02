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
	field := ""
	if entrypoint != "" {
		field = `,"kind":"interactive","entrypoint":"` + entrypoint + `"`
	}
	pid := strconv.Itoa(localPeerPID)
	writeRegistryFixture(t, s.regDir, pid+".json", `{"pid":`+pid+`,"sessionId":"`+localPeerSessionID+`","cwd":"/w2","procStart":"`+targetProcStart+
		`","version":"2.1.270","messagingSocketPath":"`+p.sock+`","name":"`+localPeerName+`","status":"idle"`+field+`}`)
	f := &fakeExecPeers{err: errors.New("the list timed out")}
	s.withExecutions(f)
	return s, f, p, ipeers.SendRequest{To: localAlias + "/" + ipeers.RefID(localPeerSessionID), Text: "made-up text", OriginInbox: s.targetSock}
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
	s, _, _, _ := unlistedEnv(t, "cli")
	env := s.local()
	replier, detail := findReplier(env.Peers, s.targetSock)
	if code, _ := classifyReplyDrop(env, replier, detail); code != ipeers.ErrNotReady {
		t.Errorf("code = %q (%q), want not_ready", code, detail)
	}
}
