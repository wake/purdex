package peers

import (
	"context"

	"github.com/wake/purdex/internal/middleware"
	ipeers "github.com/wake/purdex/internal/peers"
)

// ownEnvelope is this host's inventory as the request's principal may see it:
// its team capabilities, and its executions only as far as it can reach them.
func (m *Module) ownEnvelope(ctx context.Context, snap configSnapshot) ipeers.Envelope {
	env := m.localEnvelope(ctx, snap.hostID, snap.alias)
	p, known := middleware.PrincipalFrom(ctx)
	env.Team = teamCapsFor(snap.hosts, p, known)
	if !known || p.Kind != middleware.PrincipalAdmin {
		env.Peers = peersForHost(env.Peers)
	}
	return env
}

// repliesByMailbox reports whether an answer to origin must go by its pdx
// address: origin is a worker, or may be one while workers cannot be listed,
// and its mailbox takes peer messages. Its own inbox belongs to one turn's
// process, which may be gone by then; the address goes with its ref, since an
// idle worker's name can be given to another conversation. With the mailbox closed that inbox is
// the only way back, so it stays.
func (m *Module) repliesByMailbox(origin ipeers.PeerRecord) bool {
	if origin.RowKind != ipeers.RowKindExecution && origin.Reason != ipeers.ReasonExecutionsUnavailable {
		return false
	}
	ep := m.execPeers()
	return ep != nil && ep.MailboxEnabled() && ep.MailboxNative()
}

// notNativeHint follows ReasonMailboxNotNative to the sender.
const notNativeHint = "a worker takes peer messages only over the native channel, which its host has not turned on ([nex.peer] delivery)"

// peersForHost marks the executions undeliverable: another host cannot reach
// their mailbox yet (peer mailbox spec §5), and the daemon there would
// otherwise post to the running turn's process.
func peersForHost(rows []ipeers.PeerRecord) []ipeers.PeerRecord {
	for i := range rows {
		if r := &rows[i]; r.RowKind == ipeers.RowKindExecution && r.Reason != ipeers.ReasonMailboxDisabled {
			r.Deliverable, r.Reason = false, ipeers.ReasonMailboxLocalOnly
		}
	}
	return rows
}
