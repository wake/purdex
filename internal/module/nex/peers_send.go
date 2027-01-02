package nex

import (
	"context"
	"errors"
	"strings"

	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/hostcred"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/peers/execpeers"
)

// nativeFailurePrefix starts the detail Nexen gives a turn whose native peer
// delivery failed; the reason's code and a colon follow it
// (execution/peer_native.go, peerFailureDetail).
const nativeFailurePrefix = "peer native delivery: "

// handshakeFailurePrefix starts the detail of a turn whose process was
// started but never reported in (execution/launch.go). A message wrapped in
// the prompt is written before that, and Nexen still calls it a failed launch.
//
// Peers sends here only while delivery is native (MailboxNative), so this and
// inputFailurePrefix are a second line: they matter for the few turns Nexen
// wraps even then (one after an interrupt, a text holding an envelope tag).
const handshakeFailurePrefix = "provider handshake"

// inputFailurePrefix starts the detail of a turn whose prompt could not be
// written in full (adapter/claude.go, Start): some or all of it may be in.
const inputFailurePrefix = "starting provider: adapter: writing input to stdin"

// peerSendErrors is spec §4.2's error table: what each of the engine's errors
// says about a message that was not handed to the execution.
var peerSendErrors = []struct {
	err    error
	kind   execpeers.SendErrorKind
	detail string
}{
	{execution.ErrPeerDisabled, execpeers.SendDisabled, "peer_messages_disabled"},
	{execution.ErrPeerQueueFull, execpeers.SendQueueFull, "peer_queue_full"},
	{execution.ErrPeerInvalid, execpeers.SendInvalid, "peer_message_invalid"},
	{store.ErrInvalidMessageText, execpeers.SendInvalid, "message_text_invalid"},
	{store.ErrExecutionTerminal, execpeers.SendGone, "execution_terminal"},
	{store.ErrExecutionArchived, execpeers.SendGone, "execution_archived"},
	{store.ErrNotFound, execpeers.SendGone, "execution_not_found"},
	{hostcred.ErrNoCredential, execpeers.SendCredential, "credential_unavailable"},
	{hostcred.ErrUnreadable, execpeers.SendCredential, "credential_unavailable"},
	{hostcred.ErrExpired, execpeers.SendCredential, "credential_unavailable"},
	{hostcred.ErrNoKeychainRunner, execpeers.SendCredential, "credential_unavailable"},
	{hostcred.ErrSourceUnavailable, execpeers.SendCredential, "credential_unavailable"},
	{execution.ErrTurnFailedToLaunch, execpeers.SendTurnFailed, "turn_failed_to_launch"},
	{execution.ErrTurnStalled, execpeers.SendTurnFailed, "turn_stalled"},
}

// Send hands m to Nexen's peer mailbox. It calls nothing else on the engine:
// a peer message never interrupts a turn (spec §4.2).
func (p *execPeers) Send(ctx context.Context, executionID string, m execpeers.PeerSend) (execpeers.PeerSendResult, error) {
	res, sendErr := p.send(ctx, executionID, m)
	if sendErr != nil {
		p.m.logf("nex: peer message %s to %s (%d bytes): %s %s, turn %q", m.MsgID, executionID, len(m.Text), sendErr.Detail, sendErr.Reason, sendErr.TurnID)
		return execpeers.PeerSendResult{}, sendErr
	}
	p.m.logf("nex: peer message %s to %s (%d bytes): %s %s, turn %q", m.MsgID, executionID, len(m.Text), res.Delivery, res.Reason, res.TurnID)
	return res, nil
}

func (p *execPeers) send(ctx context.Context, executionID string, m execpeers.PeerSend) (execpeers.PeerSendResult, *execpeers.SendError) {
	sys, cfg := p.m.sys, p.m.opts.Config
	if sys.service == nil || sys.peers == nil || cfg == nil {
		return execpeers.PeerSendResult{}, &execpeers.SendError{Kind: execpeers.SendInternal, Detail: "internal"}
	}
	if m.MsgID == "" { // Nexen would make one up, and the turn could not be looked up by it
		return execpeers.PeerSendResult{}, &execpeers.SendError{Kind: execpeers.SendInvalid, Detail: "peer_message_invalid"}
	}
	r, err := sys.service.PeerMessage(ctx, execution.PeerRequest{
		ExecutionID: executionID,
		PrincipalID: "pdx:" + cfg.HostID + "/peers",
		FromName:    m.FromName,
		ReplyTo:     m.ReplyTo,
		FromMode:    m.FromMode,
		MsgID:       m.MsgID,
		Text:        m.Text,
	})
	uncertain := execpeers.PeerSendResult{TurnID: r.TurnID, Delivery: execpeers.DeliveryUncertain}
	if err == nil {
		switch r.Delivery {
		case execpeers.DeliveryQueued:
			return execpeers.PeerSendResult{TurnID: r.TurnID, Delivery: r.Delivery}, nil
		case execpeers.DeliveryDelivered:
			// COMPAT(nexen-peer-delivered-gap) revisit:2027-02-01 delete once Nexen's PeerMessage tells these apart
			// Nexen says delivered for a turn another call has only claimed, and for one whose message was then held
			// or never begun. A turn that cannot be read leaves Nexen's answer standing.
			turn, found, lerr := p.peerTurn(ctx, executionID, m.MsgID)
			if lerr != nil || !found {
				return execpeers.PeerSendResult{TurnID: r.TurnID, Delivery: r.Delivery}, nil
			}
			reason, failed := launchFailure(turn)
			switch {
			case notHandedOver(turn):
				return execpeers.PeerSendResult{}, &execpeers.SendError{Kind: execpeers.SendTurnFailed, Detail: "turn_failed_to_launch", Reason: reason, TurnID: r.TurnID}
			case !failed && turn.Pid != 0:
				return execpeers.PeerSendResult{TurnID: r.TurnID, Delivery: r.Delivery}, nil
			}
			uncertain.Reason = reason
		}
		return uncertain, nil
	}
	sendErr := &execpeers.SendError{Kind: execpeers.SendInternal, Detail: "internal", TurnID: r.TurnID}
	listed := false
	for _, e := range peerSendErrors {
		if errors.Is(err, e.err) {
			sendErr.Kind, sendErr.Detail, listed = e.kind, e.detail, true
			break
		}
	}
	if listed && r.TurnID == "" {
		return execpeers.PeerSendResult{}, sendErr // refused before the message was stored
	}
	// The message may have been stored, and then another call may have run its
	// turn whatever the error says; an unlisted error does not always name the
	// turn. Only the turn itself can say that sending again is safe.
	turn, found, lerr := p.peerTurn(ctx, executionID, m.MsgID)
	switch {
	case lerr != nil:
		return uncertain, nil
	case !found && r.TurnID == "":
		return execpeers.PeerSendResult{}, sendErr
	}
	reason, _ := launchFailure(turn)
	if listed && notHandedOver(turn) {
		sendErr.Reason = reason
		return execpeers.PeerSendResult{}, sendErr
	}
	if found {
		uncertain.TurnID, uncertain.Reason = turn.ID, reason
	}
	return uncertain, nil
}

// notHandedOver reports whether t ended, or was taken back, without its
// message having reached a process.
func notHandedOver(t store.Turn) bool {
	return t.State == "stalled" ||
		t.State == "done" && t.Pid == 0 && !strings.HasPrefix(t.Detail, handshakeFailurePrefix) &&
			!strings.HasPrefix(t.Detail, inputFailurePrefix)
}

// peerTurn reads the turn msgID opened, also when ctx has already ended: that
// is when the outcome is in doubt.
func (p *execPeers) peerTurn(ctx context.Context, executionID, msgID string) (store.Turn, bool, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.m.engineOpTimeout)
	defer cancel()
	return p.m.sys.peers.PeerTurnByMsgID(ctx, executionID, msgID)
}

// launchFailure is why t failed around the hand-over of its message, as a
// fixed code.
func launchFailure(t store.Turn) (reason string, failed bool) {
	if strings.HasPrefix(t.Detail, handshakeFailurePrefix) {
		return "handshake_failed", true
	}
	if strings.HasPrefix(t.Detail, inputFailurePrefix) {
		return "input_write_failed", true
	}
	rest, failed := strings.CutPrefix(t.Detail, nativeFailurePrefix)
	if !failed {
		return "", false
	}
	reason, _, _ = strings.Cut(rest, ":")
	return reason, true
}
