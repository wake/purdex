// Package execpeers is the seam between the nex module, which knows the
// executions, and the peers module, which addresses conversations (peer
// mailbox spec §4.1, plan C7). It holds only plain types, so neither module
// imports the other: the nex module registers an ExecPeers under RegistryKey
// in Init, and the peers module looks it up per request, treating its absence
// as "no executions" rather than an error.
package execpeers

import "context"

// RegistryKey is the service-registry key the nex module publishes its
// ExecPeers under. Registered only when the engine assembled: a daemon whose
// nex is off or soft-failed has no execution rows, and its peers inventory is
// exactly what it was before executions were listed.
const RegistryKey = "nex.peers"

// Row is one execution a peer can be addressed through: not terminal, not
// archived, and carrying a Claude Code session id.
type Row struct {
	ExecutionID string
	// SessionID is the execution's session id (Nexen's session_id, else its
	// resume_session_id when the first turn has not reported one yet),
	// lowercase.
	SessionID string
	Cwd       string
	State     string // idle | running | queued
	Title     string // Nexen's effective title, "" when none
	// PID is the running turn's process, 0 when no turn is live (idle,
	// queued, or a turn whose process has not reported yet).
	PID int
}

// PeerSend is one peer message for an execution's mailbox (spec §4.2's
// field table).
type PeerSend struct {
	FromName, ReplyTo, FromMode, MsgID, Text string
}

// The values of PeerSendResult.Delivery.
const (
	DeliveryDelivered = "delivered" // a turn started with the message
	DeliveryQueued    = "queued"    // it waits behind the running turn
	// DeliveryUncertain: the execution may have the message, and sending it
	// again could have it read twice.
	DeliveryUncertain = "delivery_uncertain"
)

// PeerSendResult is what the mailbox answered for a message it took or may
// have taken.
type PeerSendResult struct {
	TurnID   string // "" when it could not be learned
	Delivery string // Delivery* above
	// Reason is the engine's code for an uncertain delivery (held,
	// not_started, ...), "" when it gave none.
	Reason string
}

// SendErrorKind classifies a message the mailbox did not hand to the
// execution (spec §4.2's error table).
type SendErrorKind string

const (
	SendDisabled   SendErrorKind = "disabled"
	SendQueueFull  SendErrorKind = "queue_full"
	SendInvalid    SendErrorKind = "invalid"
	SendGone       SendErrorKind = "gone"
	SendCredential SendErrorKind = "credential"
	SendTurnFailed SendErrorKind = "turn_failed"
	SendInternal   SendErrorKind = "internal"
)

// SendError is every error Send returns: the message was not handed to the
// execution, so sending it again cannot have it read twice. It holds fixed
// codes only, never the engine's own error text, which may name local paths.
type SendError struct {
	Kind   SendErrorKind
	Detail string // turn_failed_to_launch, execution_archived, ...
	Reason string // the engine's code for a failed launch (no_inbox, ...), or ""
	TurnID string // "" when no turn was made
}

func (e *SendError) Error() string {
	s := "peer message not delivered: " + e.Detail
	if e.Reason != "" {
		s += " (" + e.Reason + ")"
	}
	return s
}

// ExecPeers is what the peers module may do with executions. It has no
// method that can interrupt a turn, on purpose: the peer path never
// interrupts (spec §4.2), and an interface without the verb makes that true
// by construction rather than by review.
type ExecPeers interface {
	// Rows lists every addressable execution, or fails whole: a listing
	// that could not reach every execution returns an error, never the rows
	// it did see, so a missing row is never mistaken for a gone one. Two
	// rows sharing a session id fail it too: one address cannot name two.
	Rows(ctx context.Context) ([]Row, error)
	// MailboxEnabled reports whether the assembled engine accepts peer
	// messages ([nex.peer].enabled).
	MailboxEnabled() bool
	// MailboxNative reports whether it hands them to Claude Code's own inbox
	// ([nex.peer].delivery "native") rather than wrapping them in a prompt.
	MailboxNative() bool
	// Send hands m to the execution's peer mailbox and waits for the outcome,
	// which can take about a minute. Ending ctx does not stop a delivery that
	// has begun. m.MsgID must be new for every message. Every error is a
	// *SendError.
	Send(ctx context.Context, executionID string, m PeerSend) (PeerSendResult, error)
}
