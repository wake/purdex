package peers

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/middleware"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/execpeers"
)

// A running execution's row carries its process's inbox. Once such a row is
// deliverable, nothing but the mailbox may write to it: the two lookups that
// lead to a socket refuse it whatever the row says.

func liveExecRow(deliverable bool) ipeers.PeerRecord {
	r := ipeers.PeerRecord{RowKind: ipeers.RowKindExecution, ExecutionID: "E1", Deliverable: deliverable,
		Agent: &ipeers.AgentInfo{Type: "cc", SessionID: execSessionID, PID: 7, ProcStart: "s", Inbox: "/x.sock"}}
	if !deliverable {
		r.Reason = ipeers.ReasonMailboxDisabled
	}
	return r
}

func TestFindTarget_NeverAnExecution(t *testing.T) {
	to := ipeers.WireTo{AgentSessionID: execSessionID, PID: 7, ProcStart: "s"}
	for _, deliverable := range []bool{false, true} {
		rec, detail := findTarget([]ipeers.PeerRecord{liveExecRow(deliverable)}, to)
		if rec.Agent != nil || !strings.HasSuffix(detail, ipeers.ReasonMailboxLocalOnly) {
			t.Errorf("deliverable=%v: findTarget = %+v, %q, want refused as %s", deliverable, rec, detail, ipeers.ReasonMailboxLocalOnly)
		}
	}
	plain := liveExecRow(true)
	plain.RowKind = "entry"
	if _, detail := findTarget([]ipeers.PeerRecord{plain}, to); detail != "" {
		t.Errorf("an ordinary row is refused: %q", detail)
	}
}

// Before executions could be deliverable, a worker's reply through a helper
// was refused. It still is.
func TestFindReplier_NeverAnExecution(t *testing.T) {
	for _, deliverable := range []bool{false, true} {
		_, detail := findReplier([]ipeers.PeerRecord{liveExecRow(deliverable)}, "/x.sock")
		if !strings.HasPrefix(detail, "replier is not deliverable") {
			t.Errorf("deliverable=%v: detail = %q, want the replier refused", deliverable, detail)
		}
	}
}

// Another host is told an execution takes messages from its own host only; an
// admin sees the row as it is, and a mailbox that is off stays off for both. Not
// native is for the admin only: turning it on would not let another host in.
func TestHandlePeers_ExecutionRowsPerPrincipal(t *testing.T) {
	host := middleware.Principal{Kind: middleware.PrincipalHost, Alias: remoteAlias, HostID: remoteHostID}
	admin := middleware.Principal{Kind: middleware.PrincipalAdmin}
	cases := map[string]struct {
		principal middleware.Principal
		mailbox   bool
		prompt    bool
		want      string
	}{
		"host":               {host, true, false, ipeers.ReasonMailboxLocalOnly},
		"host, mailbox off":  {host, false, false, ipeers.ReasonMailboxDisabled},
		"admin":              {admin, true, false, ""},
		"admin, mailbox off": {admin, false, false, ipeers.ReasonMailboxDisabled},
		"host, not native":   {host, true, true, ipeers.ReasonMailboxLocalOnly},
		"admin, not native":  {admin, true, true, ipeers.ReasonMailboxNotNative},
		"off and not native": {admin, false, true, ipeers.ReasonMailboxDisabled},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			s := newSendEnv(t, envOpts{})
			s.withExecutions(&fakeExecPeers{mailbox: tc.mailbox, prompt: tc.prompt, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: execSessionID, Cwd: "/w", State: "idle"}}})
			rr := doGetPeersWithContext(t, s.m, "/api/peers", middleware.WithPrincipal(context.Background(), tc.principal))
			var env ipeers.Envelope
			if err := json.Unmarshal(rr.Body.Bytes(), &env); err != nil {
				t.Fatalf("status %d: %v", rr.Code, err)
			}
			r, ok := execRowIn(env, "E1")
			if !ok || r.Deliverable != (tc.want == "") || r.Reason != tc.want {
				t.Errorf("row = %+v (found %v), want reason %q", r, ok, tc.want)
			}
			if env.Team == nil || len(env.Peers) != 2 {
				t.Errorf("team = %v, %d rows, want the rest of the envelope kept", env.Team, len(env.Peers))
			}
		})
	}
}

func TestPeersForHost_DeliverableExecutionIsWithheld(t *testing.T) {
	entry := ipeers.PeerRecord{RowKind: "entry", Deliverable: true}
	got := peersForHost([]ipeers.PeerRecord{liveExecRow(true), entry})
	if got[0].Deliverable || got[0].Reason != ipeers.ReasonMailboxLocalOnly || !got[1].Deliverable {
		t.Errorf("rows = %+v", got)
	}
}
