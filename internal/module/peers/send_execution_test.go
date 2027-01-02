package peers

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wake/purdex/internal/middleware"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/execpeers"
	"github.com/wake/purdex/internal/store"
)

// The mailbox arm of /send (peer mailbox spec §4.2), against a fake engine.

// execSendEnv is a host with one idle execution, and the request that
// addresses it from the env's own session.
func execSendEnv(t *testing.T, send func(execpeers.PeerSend) (execpeers.PeerSendResult, error)) (*sendEnv, *fakeExecPeers, ipeers.SendRequest) {
	t.Helper()
	s := newSendEnv(t, envOpts{})
	f := &fakeExecPeers{mailbox: true, send: send, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: execSessionID, Cwd: "/work/app", State: "idle"}}}
	s.withExecutions(f)
	s.m.mailboxWait = ipeers.MailboxWait
	return s, f, ipeers.SendRequest{To: localAlias + "/" + ipeers.RefID(execSessionID), Text: "made-up text", OriginInbox: s.targetSock}
}

func (s *sendEnv) originAddress() string {
	for _, r := range s.local().Peers {
		if r.Agent != nil && r.Agent.Inbox == s.targetSock {
			return r.Address
		}
	}
	s.t.Fatal("the origin has no row")
	return ""
}

func TestSendExecution_Delivered(t *testing.T) {
	for _, mode := range []string{"", ipeers.ModePrompting, ipeers.ModeBypass} {
		t.Run("mode "+mode, func(t *testing.T) {
			s, f, req := execSendEnv(t, nil)
			req.Mode = mode
			wantMode := ipeers.ModePrompting
			if mode == ipeers.ModeBypass {
				wantMode = mode
			}
			resp := s.sendOK(req)
			if resp.Result != ipeers.ResultDelivered || resp.EffectiveMode != wantMode || resp.ToHostID != localHostID || resp.To.AgentSessionID != execSessionID {
				t.Errorf("response = %+v", resp)
			}
			me := s.originAddress()
			want := execpeers.PeerSend{FromName: me, ReplyTo: me, FromMode: wantMode, MsgID: resp.MsgID, Text: req.Text}
			if sent := f.sends(); len(sent) != 1 || sent[0] != want || resp.MsgID == "" {
				t.Errorf("sent = %+v, want one %+v", sent, want)
			}
			row := s.onlyRow()
			if row.MsgID != resp.MsgID || row.NativeMsgID != "T1" || row.Result != ipeers.ResultDelivered || row.EffectiveMode != wantMode ||
				row.ToSessionID != execSessionID || row.Bytes != len(req.Text) || row.Error != "" {
				t.Errorf("audit row = %+v", row)
			}
			s.assertNoLine()
		})
	}
}

// Each outcome of the mailbox: what the sender is told, whether that says to
// send again, and the audit row.
func TestSendExecution_Outcomes(t *testing.T) {
	refused := func(kind execpeers.SendErrorKind, detail, reason, turn string) error {
		return &execpeers.SendError{Kind: kind, Detail: detail, Reason: reason, TurnID: turn}
	}
	const safe = "safe to send it again"
	cases := map[string]struct {
		res    execpeers.PeerSendResult
		err    error
		status int
		result string // the result, or the refusal's code
		detail []string
		again  bool // the text says it is safe to send again
		turn   string
	}{
		"queued":         {res: execpeers.PeerSendResult{TurnID: "T2", Delivery: execpeers.DeliveryQueued}, status: 200, result: ipeers.ResultQueued, turn: "T2"},
		"held":           {res: execpeers.PeerSendResult{TurnID: "T2", Delivery: execpeers.DeliveryUncertain, Reason: "held"}, status: 200, result: ipeers.ResultDeliveryUncertain, detail: []string{"held"}, turn: "T2"},
		"unknown answer": {res: execpeers.PeerSendResult{TurnID: "T2", Delivery: "new word"}, status: 200, result: ipeers.ResultDeliveryUncertain, turn: "T2"},
		"foreign error":  {err: errors.New("/a/local/path broke"), status: 200, result: ipeers.ResultDeliveryUncertain},
		"disabled":       {err: refused(execpeers.SendDisabled, "peer_messages_disabled", "", ""), status: 409, result: ipeers.ErrNotDeliverable, detail: []string{"peer_messages_disabled"}},
		"queue full":     {err: refused(execpeers.SendQueueFull, "peer_queue_full", "", ""), status: 429, result: "queue_full", detail: []string{"peer_queue_full", "later"}},
		"invalid":        {err: refused(execpeers.SendInvalid, "peer_message_invalid", "", ""), status: 400, result: ipeers.ErrBadRequest, detail: []string{"peer_message_invalid"}},
		"ended":          {err: refused(execpeers.SendGone, "execution_terminal", "", ""), status: 409, result: ipeers.ErrTargetGone, detail: []string{"execution_terminal"}},
		"no login":       {err: refused(execpeers.SendCredential, "credential_unavailable", "", "T3"), status: 502, result: "mailbox_error", detail: []string{"credential_unavailable", "not delivered"}, turn: "T3"},
		"no inbox":       {err: refused(execpeers.SendTurnFailed, "turn_failed_to_launch", "no_inbox", "T3"), status: 502, result: "mailbox_error", detail: []string{"turn_failed_to_launch", "no_inbox", "T3"}, again: true, turn: "T3"},
		"stalled":        {err: refused(execpeers.SendTurnFailed, "turn_stalled", "", "T3"), status: 502, result: "mailbox_error", detail: []string{"turn_stalled", "still there"}, turn: "T3"},
		"internal":       {err: refused(execpeers.SendInternal, "internal", "", ""), status: 502, result: "mailbox_error", detail: []string{"internal"}, again: true},
		"unknown kind":   {err: refused("new kind", "new_detail", "", ""), status: 502, result: "mailbox_error", detail: []string{"new_detail"}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			s, f, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) { return tc.res, tc.err })
			rr := s.send(adminCtx(), req)
			if rr.Code != tc.status {
				t.Fatalf("status = %d, want %d; body=%s", rr.Code, tc.status, rr.Body.String())
			}
			row := s.onlyRow()
			if row.Result != tc.result || row.NativeMsgID != tc.turn {
				t.Errorf("audit row = %+v, want result %q and turn %q", row, tc.result, tc.turn)
			}
			text := row.Error
			if tc.status == http.StatusOK {
				if !strings.Contains(rr.Body.String(), `"result":"`+tc.result+`"`) {
					t.Errorf("body = %s, want result %q", rr.Body.String(), tc.result)
				}
			} else if e := decodeAPIError(t, rr); e.Error != tc.result || e.Detail != text {
				t.Errorf("answer = %+v, want %q with the audit row's text %q", e, tc.result, text)
			}
			for _, part := range tc.detail {
				if !strings.Contains(text, part) {
					t.Errorf("text %q lacks %q", text, part)
				}
			}
			if strings.Contains(text, safe) != tc.again {
				t.Errorf("text %q, want %q in it: %v", text, safe, tc.again)
			}
			if strings.Contains(text+rr.Body.String(), "/a/local/path") {
				t.Errorf("the engine's own text got out: %q %s", text, rr.Body.String())
			}
			if n := len(f.sends()); n != 1 {
				t.Errorf("sends = %d, want one and never a resend", n)
			}
			s.assertNoLine()
		})
	}
}

// A delivery that outlasts the wait is answered delivery_uncertain at once,
// and the log later shows how it really ended: also that nothing was written.
func TestSendExecution_LateOutcomeReachesTheLog(t *testing.T) {
	cases := map[string]struct {
		res    execpeers.PeerSendResult
		err    error
		result string
		text   string
	}{
		"delivered":     {res: execpeers.PeerSendResult{TurnID: "T9", Delivery: execpeers.DeliveryDelivered}, result: ipeers.ResultDelivered},
		"never written": {err: &execpeers.SendError{Kind: execpeers.SendTurnFailed, Detail: "turn_failed_to_launch", Reason: "no_inbox", TurnID: "T9"}, result: "mailbox_error", text: "safe to send it again"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			release := make(chan struct{})
			s, f, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) { <-release; return tc.res, tc.err })
			s.m.mailboxWait = time.Millisecond
			resp := s.sendOK(req)
			if resp.Result != ipeers.ResultDeliveryUncertain {
				t.Fatalf("result = %q, want delivery_uncertain", resp.Result)
			}
			if row := s.onlyRow(); row.Result != ipeers.ResultDeliveryUncertain || row.Error == "" || row.EffectiveMode != "" {
				t.Errorf("row while waiting = %+v", row)
			}
			close(release)
			s.m.workers.Wait()
			msgs := decodeLog(t, getLog(t, s.m, adminCtx(), ""))
			if len(msgs) != 1 || msgs[0]["msg_id"] != resp.MsgID || msgs[0]["result"] != tc.result || msgs[0]["native_msg_id"] != "T9" {
				t.Fatalf("log = %+v, want the final result %q", msgs, tc.result)
			}
			if mode := msgs[0]["effective_mode"]; (mode == ipeers.ModePrompting) != (tc.err == nil) {
				t.Errorf("effective_mode = %q, want one only for a message the worker got", mode)
			}
			if text := msgs[0]["error"].(string); !strings.Contains(text, tc.text) || tc.text == "" && text != "" {
				t.Errorf("log error = %q, want %q", text, tc.text)
			}
			if n := len(f.sends()); n != 1 {
				t.Errorf("sends = %d, want one", n)
			}
		})
	}
}

// A caller that leaves does not lose the outcome.
func TestSendExecution_CallerLeavesAndTheOutcomeIsStillRecorded(t *testing.T) {
	release, entered := make(chan struct{}), make(chan struct{})
	s, _, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) {
		close(entered)
		<-release
		return execpeers.PeerSendResult{TurnID: "T9", Delivery: execpeers.DeliveryDelivered}, nil
	})
	ctx, leave := context.WithCancel(adminCtx())
	s.m.mailboxWait = time.Hour
	answered := make(chan string, 1)
	go func() { answered <- s.send(ctx, req).Body.String() }()
	<-entered
	leave()
	select {
	case body := <-answered:
		if !strings.Contains(body, ipeers.ResultDeliveryUncertain) {
			t.Errorf("answer = %s", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the handler keeps waiting for a caller that left")
	}
	close(release)
	s.m.workers.Wait()
	if row := s.onlyRow(); row.Result != ipeers.ResultDelivered || row.NativeMsgID != "T9" {
		t.Errorf("row = %+v, want the delivery recorded", row)
	}
}

// What the request had already used comes off the wait.
func TestSendExecution_TimeAlreadySpentShortensTheWait(t *testing.T) {
	release := make(chan struct{})
	s, _, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) {
		<-release
		return execpeers.PeerSendResult{Delivery: execpeers.DeliveryDelivered}, nil
	})
	defer s.m.workers.Wait()
	defer close(release)
	rr := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		r := httptest.NewRequest(http.MethodPost, "/api/peers/send", nil)
		s.m.sendExecution(rr, r, time.Now().Add(-ipeers.SenderWorstCase), 1, ipeers.DeliverRequest{MsgID: "m", Text: req.Text}, "E1", "mlab/a", ipeers.SendResponse{})
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("it waits as if nothing had been spent")
	}
}

// An outcome that is there when the wait ends is recorded, whichever of the
// two is seen first, and also when the module no longer takes workers.
func TestFollowMailbox_AnOutcomeAlreadyThereIsRecorded(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	for i := 0; i < 40; i++ {
		id, err := s.f.audit.Insert(store.PeerMessage{MsgID: "m", Direction: store.DirOut})
		if err != nil {
			t.Fatal(err)
		}
		if i == 39 {
			s.m.noticeMu.Lock()
			s.m.noticeClosed = true
			s.m.noticeMu.Unlock()
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		done := make(chan mailboxOutcome, 1)
		done <- mailboxOutcome{res: execpeers.PeerSendResult{Delivery: execpeers.DeliveryDelivered}}
		s.m.followMailbox(ctx, cancel, done, id, "m", ipeers.ModePrompting)
		s.m.workers.Wait()
	}
	for i, row := range s.rows() {
		if row.Result != ipeers.ResultDelivered {
			t.Fatalf("row %d = %+v, want the outcome that was there", i, row)
		}
	}
}

// The engine takes at most 128 bytes of reply address; a longer name is
// replaced by the ref, which reaches the same session.
func TestSendExecution_ALongSenderNameRepliesToTheRef(t *testing.T) {
	s, f, _ := execSendEnv(t, nil)
	for n, want := range map[int]string{128: "", 129: "mlab/_abc123"} {
		from := "mlab/" + strings.Repeat("n", n-5)
		if want == "" {
			want = from
		}
		r := httptest.NewRequest(http.MethodPost, "/api/peers/send", nil)
		s.m.sendExecution(httptest.NewRecorder(), r, time.Now(), 1, ipeers.DeliverRequest{MsgID: "m", From: ipeers.WireFrom{Address: "_abc123"}}, "E1", from, ipeers.SendResponse{})
		sent := f.sends()
		if got := sent[len(sent)-1]; got.ReplyTo != want || got.FromName != from {
			t.Errorf("%d bytes: reply_to %q from_name %q, want reply_to %q", n, got.ReplyTo, got.FromName, want)
		}
	}
}

// Stop does not wait for a mailbox that answers nobody, and the row keeps
// saying that the outcome is unknown.
func TestSendExecution_StopEndsTheWait(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	s, _, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) {
		<-release
		return execpeers.PeerSendResult{Delivery: execpeers.DeliveryDelivered}, nil
	})
	s.m.mailboxWait = time.Millisecond
	s.sendOK(req)
	stopped := make(chan struct{})
	go func() { _ = s.m.Stop(context.Background()); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop waits for the mailbox")
	}
	if row := s.onlyRow(); row.Result != ipeers.ResultDeliveryUncertain {
		t.Errorf("row = %+v", row)
	}
}

// A worker that addresses itself: one session has one row, so the sender and
// the target are the same one.
// A message is never wrapped in a worker's prompt: while the engine would do
// that, the sender is refused and told why, and nothing reaches the mailbox.
func TestSendExecution_RefusedUnlessNative(t *testing.T) {
	s, f, req := execSendEnv(t, nil)
	f.prompt = true
	rr := s.send(adminCtx(), req)
	got := decodeAPIError(t, rr)
	if rr.Code != http.StatusConflict || got.Error != ipeers.ErrNotDeliverable || got.Detail != ipeers.ReasonMailboxNotNative+": "+notNativeHint {
		t.Errorf("send = %d %+v, want 409 not_deliverable with the reason and the hint", rr.Code, got)
	}
	if sent := f.sends(); len(sent) != 0 {
		t.Errorf("the mailbox was handed %d messages", len(sent))
	}
}

func TestSendExecution_SelfTarget(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	f := &fakeExecPeers{mailbox: true, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: targetSessionID, Cwd: "/w", State: "running", PID: targetPID}}}
	s.withExecutions(f)
	req := ipeers.SendRequest{To: localAlias + "/" + ipeers.RefID(targetSessionID), Text: "x", OriginInbox: s.targetSock}
	assertRefused(t, s.send(adminCtx(), req), http.StatusBadRequest, ipeers.ErrSelfTarget)
	if len(f.sends()) != 0 || len(s.rows()) != 0 {
		t.Errorf("sends %v, rows %v, want none", f.sends(), s.rows())
	}
	s.assertNoLine()
}

// The pair limit counts sessions: neither side gets a fresh allowance from
// running in a new process, as a worker does on every turn.
func TestSendExecution_PairLimitIsPerSession(t *testing.T) {
	s, f, req := execSendEnv(t, nil)
	const sid = "dddddddd-0000-4000-8000-000000000002"
	socks := []string{s.addLocalPeerWithDeadInbox("sender-a", sid, 9001), s.addLocalPeerWithDeadInbox("sender-a", sid, 9002)}
	for i := 0; i < ipeers.PairRateLimit; i++ {
		req.OriginInbox = socks[i%2]
		f.rows[0].PID = 5000 + i
		s.sendOK(req)
	}
	assertRefused(t, s.send(adminCtx(), req), http.StatusTooManyRequests, ipeers.ErrRateLimited)
	if n := len(f.sends()); n != ipeers.PairRateLimit {
		t.Errorf("sends = %d, want %d", n, ipeers.PairRateLimit)
	}
	rows := s.rows()
	if last := rows[len(rows)-1]; last.Result != ipeers.ErrRateLimited {
		t.Errorf("last row = %+v, want the refusal audited", last)
	}
}

// What the daemon itself has to say does not wake a worker, whichever
// in-process sender it goes through.
func TestSendExecution_DaemonNoticesAreRefused(t *testing.T) {
	s, f, req := execSendEnv(t, nil)
	self := req
	f.rows = append(f.rows, execpeers.Row{ExecutionID: "E2", SessionID: targetSessionID, Cwd: "/w", State: "running", PID: targetPID})
	self.To = localAlias + "/" + ipeers.RefID(targetSessionID)
	sender := moduleSender{m: s.m}
	for name, call := range map[string]func() error{
		"another session's voice": func() error { _, err := sender.Send(context.Background(), req); return err },
		"its own voice":           func() error { _, err := sender.SendSelfNotice(context.Background(), self); return err },
	} {
		var se *SendError
		if err := call(); !errors.As(err, &se) || se.Status != http.StatusConflict || se.API.Error != ipeers.ErrNotDeliverable {
			t.Errorf("%s: err = %v, want 409 not_deliverable", name, err)
		}
	}
	if len(f.sends()) != 0 || len(s.rows()) != 0 {
		t.Errorf("sends %v, rows %v, want none", f.sends(), s.rows())
	}
	s.assertNoLine()
}

// Another host's /deliver to a running worker whose row is deliverable: it is
// refused, and neither the socket nor the mailbox sees anything.
func TestDeliver_ADeliverableExecutionIsNeverWrittenTo(t *testing.T) {
	s := newSendEnv(t, envOpts{})
	f := &fakeExecPeers{mailbox: true, rows: []execpeers.Row{{ExecutionID: "E1", SessionID: targetSessionID, Cwd: "/w", State: "running", PID: targetPID}}}
	s.withExecutions(f)
	if r, ok := execRowIn(s.local(), "E1"); !ok || !r.Deliverable || r.Agent.Inbox != s.targetSock {
		t.Fatalf("row = %+v, want a deliverable worker with the socket", r)
	}
	ctx := middleware.WithPrincipal(context.Background(), middleware.Principal{Kind: middleware.PrincipalHost, Alias: remoteAlias, HostID: remoteHostID})
	if rr := s.post(ctx, s.request()); rr.Code == http.StatusOK || !strings.Contains(rr.Body.String(), ipeers.ReasonMailboxLocalOnly) {
		t.Errorf("deliver = %d %s, want refused as %s", rr.Code, rr.Body.String(), ipeers.ReasonMailboxLocalOnly)
	}
	if len(f.sends()) != 0 {
		t.Errorf("the mailbox got %v", f.sends())
	}
	s.assertNoLine()
}

// The log names ids, codes and lengths, never the message.
func TestSendExecution_TheTextIsNotLogged(t *testing.T) {
	var mu sync.Mutex
	var out bytes.Buffer
	s, _, req := execSendEnv(t, func(execpeers.PeerSend) (execpeers.PeerSendResult, error) {
		return execpeers.PeerSendResult{}, errors.New("/a/local/path broke")
	})
	s.m.logf = func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		log.New(&out, "", 0).Print(fmt.Sprintf(format, args...))
	}
	s.send(adminCtx(), req)
	for i := 0; i <= ipeers.PairRateLimit; i++ {
		s.send(adminCtx(), req)
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(out.String(), ipeers.ErrRateLimited) || strings.Contains(out.String(), req.Text) || strings.Contains(out.String(), "/a/local/path") {
		t.Errorf("log = %q, want the codes without the text", out.String())
	}
}
