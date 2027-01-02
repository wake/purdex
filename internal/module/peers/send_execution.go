package peers

// The mailbox arm of POST /api/peers/send (peer mailbox spec §4.2): a target
// that is an execution on this host. The engine's mailbox takes the message;
// nothing here writes to the running turn's socket, and nothing interrupts it.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/peers/execpeers"
)

// mailboxDeliveryCap is how long the outcome of one delivery is waited for
// once its sender has been answered: the engine takes about 62 s at worst.
const mailboxDeliveryCap = 75 * time.Second

// maxReplyTo is the engine's limit on reply_to (execution/peer.go).
const maxReplyTo = 128

// mailboxPending is the audit text of a row whose outcome is not known yet.
const mailboxPending = "the worker's mailbox had not answered yet"

// execPeers is the nex module's side of the seam, nil when it has none.
func (m *Module) execPeers() execpeers.ExecPeers {
	if m.core == nil || m.core.Registry == nil {
		return nil
	}
	svc, _ := m.core.Registry.Get(execpeers.RegistryKey)
	ep, _ := svc.(execpeers.ExecPeers)
	return ep
}

// mailboxOutcome is what Send returned.
type mailboxOutcome struct {
	res execpeers.PeerSendResult
	err error
}

// mailboxVerdict is an outcome as the sender and the audit row get it. With
// status 200 result is a Result*, otherwise it is the refusal's wire code.
type mailboxVerdict struct {
	status               int
	result, text, turnID string
}

// mailboxRefusals is spec §4.2's error table: the answer for each kind.
var mailboxRefusals = map[execpeers.SendErrorKind]struct {
	status int
	code   string
}{
	execpeers.SendDisabled:   {http.StatusConflict, ipeers.ErrNotDeliverable},
	execpeers.SendQueueFull:  {http.StatusTooManyRequests, ipeers.ErrQueueFull},
	execpeers.SendInvalid:    {http.StatusBadRequest, ipeers.ErrBadRequest},
	execpeers.SendGone:       {http.StatusConflict, ipeers.ErrTargetGone},
	execpeers.SendCredential: {http.StatusBadGateway, ipeers.ErrMailboxError},
	execpeers.SendTurnFailed: {http.StatusBadGateway, ipeers.ErrMailboxError},
	execpeers.SendInternal:   {http.StatusBadGateway, ipeers.ErrMailboxError},
}

// mailboxHints tells the sending agent what to do about a refusal, by its
// detail code. None of these messages reached the worker.
var mailboxHints = map[string]string{
	"peer_messages_disabled": "this host's workers take no peer messages",
	"peer_queue_full":        "the worker already holds as many messages as it will take; send it again later",
	"execution_terminal":     "the worker has ended",
	"execution_archived":     "the worker has been archived",
	"execution_not_found":    "the worker no longer exists",
	"credential_unavailable": "this host's Claude login cannot be used, so the worker could not be started; the message was not delivered",
	"turn_failed_to_launch":  "the message did not reach the worker; it is safe to send it again",
	"turn_stalled":           "the worker never read the message; check that it is still there, then send it again",
	"internal":               "the message did not reach the worker; it is safe to send it again",
}

func (o mailboxOutcome) verdict() mailboxVerdict {
	if o.err == nil {
		v := mailboxVerdict{status: http.StatusOK, result: ipeers.ResultDeliveryUncertain, text: o.res.Reason, turnID: o.res.TurnID}
		switch o.res.Delivery {
		case execpeers.DeliveryDelivered:
			v.result = ipeers.ResultDelivered
		case execpeers.DeliveryQueued:
			v.result = ipeers.ResultQueued
		}
		return v
	}
	var se *execpeers.SendError
	if !errors.As(o.err, &se) { // outside Send's contract: nothing says the worker did not get it
		return mailboxVerdict{status: http.StatusOK, result: ipeers.ResultDeliveryUncertain, text: "internal"}
	}
	refusal, ok := mailboxRefusals[se.Kind]
	if !ok {
		refusal = mailboxRefusals[execpeers.SendInternal]
	}
	text := se.Detail
	if se.Reason != "" {
		text += " (" + se.Reason + ")"
	}
	if se.TurnID != "" {
		text += ", turn " + se.TurnID
	}
	if hint := mailboxHints[se.Detail]; hint != "" {
		text += ": " + hint
	}
	return mailboxVerdict{status: refusal.status, result: refusal.code, text: text, turnID: se.TurnID}
}

// sendExecution hands dreq's message to the execution's mailbox and writes the
// /send response. answer is the response so far; the audit row auditID gets
// every outcome, also one that comes after the sender was answered. started is
// when the request came in: what was spent before this comes off the wait, so
// the answer stays ahead of the caller's own timeout.
func (m *Module) sendExecution(w http.ResponseWriter, r *http.Request, started time.Time, auditID int64, dreq ipeers.DeliverRequest, executionID, originAddress string, answer ipeers.SendResponse) {
	if answer.EffectiveMode != ipeers.ModeBypass { // the mailbox knows two modes; an undeclared one is the careful one
		answer.EffectiveMode = ipeers.ModePrompting
	}
	// By session alone: a worker runs each turn in a new process, so a limit
	// that counted processes would never stop two workers answering each other.
	pair := pairKey{
		From: ipeers.OriginKey{HostID: dreq.From.HostID, AgentSessionID: dreq.From.AgentSessionID},
		To:   ipeers.OriginKey{HostID: answer.ToHostID, AgentSessionID: dreq.To.AgentSessionID},
	}
	if !m.pairs.Allow(pair) {
		const detail = "pair rate limit exceeded"
		m.setResult(auditID, "", ipeers.ErrRateLimited, detail)
		m.logf("peers: send %s to execution %s refused (%s)", dreq.MsgID, executionID, ipeers.ErrRateLimited)
		writeWireError(w, http.StatusTooManyRequests, ipeers.APIError{Error: ipeers.ErrRateLimited, Detail: detail})
		return
	}

	replyTo := originAddress
	if alias, _, ok := strings.Cut(originAddress, "/"); ok && len(replyTo) > maxReplyTo {
		replyTo = alias + "/" + dreq.From.Address // the ref
	}

	// Under stopCtx, not the request's: a caller that leaves must not turn a
	// delivery into an unrecorded one. Send may outlive its ctx, so it runs on
	// its own goroutine and nothing joins it.
	sendCtx, cancel := context.WithTimeout(m.stopCtx, mailboxDeliveryCap)
	done := make(chan mailboxOutcome, 1)
	go func() {
		ep := m.execPeers()
		if ep == nil {
			done <- mailboxOutcome{err: &execpeers.SendError{Kind: execpeers.SendInternal, Detail: "internal"}}
			return
		}
		res, err := ep.Send(sendCtx, executionID, execpeers.PeerSend{
			FromName: originAddress, ReplyTo: replyTo, FromMode: answer.EffectiveMode, MsgID: dreq.MsgID, Text: dreq.Text,
		})
		done <- mailboxOutcome{res, err}
	}()

	wait := time.NewTimer(min(m.mailboxWait, ipeers.SenderWorstCase-time.Since(started)))
	defer wait.Stop()
	v := mailboxVerdict{status: http.StatusOK, result: ipeers.ResultDeliveryUncertain, text: mailboxPending}
	pending := false
	select {
	case out := <-done:
		v = out.verdict()
	case <-wait.C:
		pending = true
	case <-r.Context().Done():
		pending = true
	case <-sendCtx.Done():
		pending = true
	}
	if pending { // recorded first, and without a mode: the final outcome is written over it
		m.recordMailbox(auditID, "", v)
		m.followMailbox(sendCtx, cancel, done, auditID, dreq.MsgID, answer.EffectiveMode)
	} else {
		m.recordMailbox(auditID, answer.EffectiveMode, v)
		cancel()
	}
	if v.status != http.StatusOK {
		writeWireError(w, v.status, ipeers.APIError{Error: v.result, Detail: v.text})
		return
	}
	answer.Result = v.result
	_ = json.NewEncoder(w).Encode(answer)
}

// followMailbox records the outcome of a delivery whose sender was already
// answered. It ends with the module: a delivery still open then stays
// delivery_uncertain in the audit.
func (m *Module) followMailbox(ctx context.Context, cancel context.CancelFunc, done <-chan mailboxOutcome, auditID int64, msgID, mode string) {
	record := func(out mailboxOutcome) {
		v := out.verdict()
		m.recordMailbox(auditID, mode, v)
		m.logf("peers: send %s: the mailbox answered after its sender was: %s", msgID, v.result)
	}
	// An outcome that is already there counts, also when the wait is over.
	last := func() {
		select {
		case out := <-done:
			record(out)
		default:
			m.logf("peers: send %s: stopped waiting for the mailbox", msgID)
		}
	}
	// Admission and Stop's close share a lock, as for the notice workers.
	m.noticeMu.Lock()
	if m.noticeClosed {
		m.noticeMu.Unlock()
		last()
		cancel()
		return
	}
	m.workers.Add(1)
	m.noticeMu.Unlock()
	go func() {
		defer m.workers.Done()
		defer cancel()
		select {
		case out := <-done:
			record(out)
		case <-ctx.Done():
			last()
		}
	}()
}

// recordMailbox writes v into the audit row, the turn's id as the receiver's
// own id for the message.
func (m *Module) recordMailbox(auditID int64, mode string, v mailboxVerdict) {
	if v.turnID != "" {
		if err := m.audit.SetNativeMsgID(auditID, v.turnID); err != nil {
			m.logf("peers: audit row %d: set native id: %v", auditID, err)
		}
	}
	if v.status != http.StatusOK {
		mode = ""
	}
	m.setResult(auditID, mode, v.result, v.text)
}
