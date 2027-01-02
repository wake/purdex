package peers

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/execpeers"
)

// Execution rows through the module (peer mailbox spec §4.1, plan P4 step 2).

const execSessionID = "eeeeeeee-0000-4000-8000-000000000001"

type fakeExecPeers struct {
	rows    []execpeers.Row
	err     error
	mailbox bool
	prompt  bool // the engine wraps peer messages in a prompt

	send func(execpeers.PeerSend) (execpeers.PeerSendResult, error) // nil ⇒ delivered as turn T1
	mu   sync.Mutex
	sent []execpeers.PeerSend
}

func (f *fakeExecPeers) Rows(context.Context) ([]execpeers.Row, error) { return f.rows, f.err }
func (f *fakeExecPeers) MailboxEnabled() bool                          { return f.mailbox }
func (f *fakeExecPeers) MailboxNative() bool                           { return !f.prompt }
func (f *fakeExecPeers) Send(_ context.Context, _ string, p execpeers.PeerSend) (execpeers.PeerSendResult, error) {
	f.mu.Lock()
	f.sent = append(f.sent, p)
	f.mu.Unlock()
	if f.send != nil {
		return f.send(p)
	}
	return execpeers.PeerSendResult{TurnID: "T1", Delivery: execpeers.DeliveryDelivered}, nil
}

func (f *fakeExecPeers) sends() []execpeers.PeerSend {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]execpeers.PeerSend(nil), f.sent...)
}

func (s *sendEnv) withExecutions(f *fakeExecPeers) {
	s.m.core.Registry.Register(execpeers.RegistryKey, f)
}

func (s *sendEnv) local() ipeers.Envelope {
	return s.m.localEnvelope(context.Background(), localHostID, localAlias)
}

func execRowIn(env ipeers.Envelope, id string) (ipeers.PeerRecord, bool) {
	for _, r := range env.Peers {
		if r.ExecutionID == id {
			return r, true
		}
	}
	return ipeers.PeerRecord{}, false
}

// No nex module: nothing changes. With one, each execution is a row named
// from its cwd's basename (it has never had a registry name), listed whether
// or not its mailbox is on.
func TestLocalEnvelope_ExecutionRows(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	before := s.local()
	if before.ExecutionsUnavailable || len(before.Peers) != 1 {
		t.Fatalf("without nex: flag %v, rows %+v", before.ExecutionsUnavailable, before.Peers)
	}

	f := &fakeExecPeers{mailbox: true, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: execSessionID, Cwd: "/work/My Repo", State: "idle"}}}
	s.withExecutions(f)
	r, ok := execRowIn(s.local(), "E1")
	want := vname(t, "my-repo", execSessionID)
	if !ok || r.RowKind != ipeers.RowKindExecution || r.Name != want || r.Address != localAlias+"/"+want {
		t.Fatalf("execution row = %+v (found %v), want named %q", r, ok, want)
	}
	if !r.Deliverable || r.Reason != "" {
		t.Errorf("deliverable/reason = %v/%q, want true", r.Deliverable, r.Reason)
	}

	f.mailbox = false
	if r, ok := execRowIn(s.local(), "E1"); !ok || r.Deliverable || r.Reason != ipeers.ReasonMailboxDisabled || r.Name != want {
		t.Errorf("mailbox off: row = %+v (found %v)", r, ok)
	}
}

// A listing failure lists no execution and says so; an address that then
// matches nothing is not-ready (503), never peer_not_found.
func TestSend_ExecutionsUnavailableMissIsNotReady(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	s.withExecutions(&fakeExecPeers{err: errors.New("repeated cursor")})
	env := s.local()
	if !env.ExecutionsUnavailable || env.Partial {
		t.Errorf("executions_unavailable/partial = %v/%v, want true/false", env.ExecutionsUnavailable, env.Partial)
	}
	req := s.localSendReq()
	req.To = localAlias + "/nobody-x1"
	if rr := s.send(adminCtx(), req); rr.Code != http.StatusServiceUnavailable || decodeAPIError(t, rr).Error != ipeers.ErrNotReady {
		t.Errorf("miss = %d %s, want 503 not_ready", rr.Code, rr.Body.String())
	}
}

// A remote's sleeping execution row keeps its name and address here too.
func TestNormalizeRemoteRows_ExecutionRowKeepsItsName(t *testing.T) {
	row := ipeers.PeerRecord{RowKind: ipeers.RowKindExecution, Ref: ipeers.RefID(execSessionID), Name: "app-xx",
		Agent: &ipeers.AgentInfo{Type: "cc", SessionID: execSessionID}}
	got := normalizeRemoteRows([]ipeers.PeerRecord{row}, remoteAlias, remoteHostID, ipeers.AddressVersionV5)[0]
	if got.Name != "app-xx" || got.Address != remoteAlias+"/app-xx" {
		t.Errorf("name/address = %q/%q", got.Name, got.Address)
	}
}

// A running execution's own process folds into its execution row, and that
// row is still the origin of the process's own `pdx msg send`.
func TestSend_RunningExecutionIsAnOrigin(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	p := s.addLocalPeer(localPeerName, localPeerSessionID, localPeerPID)
	s.withExecutions(&fakeExecPeers{mailbox: true, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: targetSessionID, Cwd: "/w", State: "running", PID: targetPID}}})
	env := s.local()
	if r, ok := execRowIn(env, "E1"); !ok || r.Agent.Inbox != s.targetSock || len(env.Peers) != 2 {
		t.Fatalf("rows = %+v, want the origin folded into E1", env.Peers)
	}
	if resp := s.sendOK(s.localSendReq()); resp.Result != ipeers.ResultDelivered {
		t.Errorf("result = %q", resp.Result)
	}
	p.recvLine()
}
