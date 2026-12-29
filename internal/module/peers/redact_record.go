package peers

import ipeers "github.com/wake/purdex/internal/peers"

// redactRecord scrubs secret from every string field a peer row carries —
// Peers rows are the peer's own text as much as its Error is. A field
// missing here fails TestRedactRecord_EveryStringField.
func redactRecord(rec *ipeers.PeerRecord, secret string) {
	if secret == "" {
		return
	}
	rec.Host = redactSecret(rec.Host, secret)
	rec.HostID = redactSecret(rec.HostID, secret)
	rec.Address = redactSecret(rec.Address, secret)
	rec.RowKind = redactSecret(rec.RowKind, secret)
	rec.Ref = redactSecret(rec.Ref, secret)
	rec.Name = redactSecret(rec.Name, secret)
	rec.Title = redactSecret(rec.Title, secret)
	rec.TitleSource = redactSecret(rec.TitleSource, secret)
	rec.SessionCode = redactSecret(rec.SessionCode, secret)
	rec.SessionName = redactSecret(rec.SessionName, secret)
	rec.TmuxInstance = redactSecret(rec.TmuxInstance, secret)
	rec.TmuxName = redactSecret(rec.TmuxName, secret)
	rec.Cwd = redactSecret(rec.Cwd, secret)
	rec.Reason = redactSecret(rec.Reason, secret)
	rec.ExecutionID = redactSecret(rec.ExecutionID, secret)
	rec.ExecState = redactSecret(rec.ExecState, secret)
	if rec.PreviousRefs != nil {
		refs := make([]string, len(rec.PreviousRefs))
		for i, ref := range rec.PreviousRefs {
			refs[i] = redactSecret(ref, secret)
		}
		rec.PreviousRefs = refs
	}
	if rec.Agent != nil {
		a := *rec.Agent
		a.Type = redactSecret(a.Type, secret)
		a.SessionID = redactSecret(a.SessionID, secret)
		a.PeerName = redactSecret(a.PeerName, secret)
		a.ProcStart = redactSecret(a.ProcStart, secret)
		a.Inbox = redactSecret(a.Inbox, secret)
		a.Status = redactSecret(a.Status, secret)
		a.Version = redactSecret(a.Version, secret)
		if a.Context != nil {
			c := *a.Context
			c.ModelID = redactSecret(c.ModelID, secret)
			c.Effort = redactSecret(c.Effort, secret)
			a.Context = &c
		}
		rec.Agent = &a
	}
}
