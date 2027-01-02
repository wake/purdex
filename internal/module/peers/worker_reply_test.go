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
// Its pdx address is there either way, with the ref when it is the only way back.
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
			if name == "native" { // an idle worker's name can be given to another conversation
				s.nameAs("same-name", targetSessionID, localPeerSessionID)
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
			wrap, ok := ccuds.Parse(fr.Message.Content)
			if !ok {
				t.Fatalf("content = %q, want a wrapper", fr.Message.Content)
			}
			want := ""
			if tc.inbox {
				want = "uds:" + s.targetSock
			} else {
				me += " [" + strings.TrimPrefix(ipeers.RefID(targetSessionID), "_") + "]"
			}
			if fr.From != want || wrap.From != want {
				t.Errorf("from = %q, in the wrapper %q, want %q in both", fr.From, wrap.From, want)
			}
			if wrap.FromName != me {
				t.Errorf("name = %q, want %q", wrap.FromName, me)
			}
			if name != "native" {
				return
			}
			// the name it offers is where an answer goes: to the mailbox, not the process
			s.m.mailboxWait = ipeers.MailboxWait
			s.sendOK(ipeers.SendRequest{To: wrap.FromName, Text: "made-up answer", OriginInbox: p.sock})
			if sent := tc.nex.sends(); len(sent) != 1 || sent[0].Text != "made-up answer" {
				t.Errorf("the mailbox got %+v, want the answer", sent)
			}
		})
	}
}
