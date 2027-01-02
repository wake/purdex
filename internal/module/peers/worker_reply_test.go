package peers

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/ccuds"
	"github.com/wake/purdex/internal/peers/execpeers"
)

// A worker's message to a session on its own host (#4739) offers its process's
// inbox as the reply address only while its mailbox could not take the answer.
// Its pdx address is there either way.
func TestSend_AWorkersReplyAddress(t *testing.T) {
	worker := []execpeers.Row{{ExecutionID: "E1", SessionID: targetSessionID, Cwd: "/w", State: "running", PID: targetPID}}
	unlisted := errors.New("the list timed out")
	for name, tc := range map[string]struct {
		nex   *fakeExecPeers
		inbox bool
	}{
		"native":                  {&fakeExecPeers{mailbox: true, rows: worker}, false},
		"prompt":                  {&fakeExecPeers{mailbox: true, prompt: true, rows: worker}, true},
		"mailbox off":             {&fakeExecPeers{rows: worker}, true},
		"may be a worker, native": {&fakeExecPeers{mailbox: true, err: unlisted}, false},
		"may be a worker, prompt": {&fakeExecPeers{mailbox: true, prompt: true, err: unlisted}, true},
		"an ordinary session":     {&fakeExecPeers{mailbox: true}, true},
		"an ordinary one, no nex": {nil, true},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSendEnv(t, envOpts{})
			p := s.addLocalPeer(localPeerName, localPeerSessionID, localPeerPID)
			if tc.nex != nil {
				s.withExecutions(tc.nex)
			}
			req := s.localSendReq()
			req.To = localAlias + "/" + ipeers.RefID(localPeerSessionID)
			me := s.originAddress()
			if tc.nex != nil && tc.nex.err != nil {
				s.registerWithEntrypoint(p, "cli") // a terminal still takes messages
			}
			s.sendOK(req)

			line := p.recvLine()
			var fr ccuds.Frame
			if err := json.Unmarshal([]byte(line), &fr); err != nil {
				t.Fatal(err)
			}
			if sock, _ := ccuds.FromSocket(fr.From); (sock == s.targetSock) != tc.inbox || strings.Contains(line, s.targetSock) != tc.inbox {
				t.Errorf("frame = %s, want the sender's inbox in it: %v", line, tc.inbox)
			}
			if !strings.Contains(fr.Message.Content, `from-name="`+me+`"`) {
				t.Errorf("content = %q, want the name %q", fr.Message.Content, me)
			}
		})
	}
}
