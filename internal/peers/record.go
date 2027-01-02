package peers

import (
	"sort"

	"github.com/wake/purdex/internal/peers/execpeers"
)

// RowKindExecution is an execution row's RowKind (peer mailbox spec §4.1):
// one per live Nexen execution, addressable even while it sleeps.
const RowKindExecution = "execution"

// The reasons an execution row is not deliverable.
const (
	ReasonMailboxDisabled = "mailbox_disabled"
	// ReasonMailboxNotNative: the engine would wrap the message in the worker's
	// prompt, which a peer message must never be.
	ReasonMailboxNotNative = "mailbox_not_native"
	// ReasonMailboxLocalOnly: an execution takes peer messages from its own
	// host only, whatever the row says to that host.
	ReasonMailboxLocalOnly = "mailbox_local_only"
)

// ReasonExecutionsUnavailable: the execution list could not be read, and this
// process may be a worker, which only its mailbox may write to. It passes:
// every refusal on it is not_ready, never a verdict.
const ReasonExecutionsUnavailable = "executions_unavailable"

// SessionSummary is one tmux session as the daemon's inventory describes it.
type SessionSummary struct {
	Code, Name, Cwd, TmuxInstance string
}

// Owner is the agent module's resolved owner of a session (the most
// recently active root agent frame among the session's panes).
type Owner struct {
	AgentType, SessionID, Cwd, TmuxPaneID string
	LastSeenAt                            int64
	Status                                string // Purdex agent status of the owning frame (Task 4)
}

// ContextInfo is the last context-window reading a CC session's statusline
// reported, as the peers wire carries it (lead-team-relay spec §8.6:
// `agent.context {used_percentage, window, at}`). UsedPercentage is nil
// when CC has not reported one yet (null early in a session).
type ContextInfo struct {
	UsedPercentage *float64 `json:"used_percentage"`
	Window         int      `json:"window"`
	At             int64    `json:"at"`
	// ModelID and Effort are the same reading's (cross-host team spec §8: a lead host shows a remote member's MODEL
	// from here). Additive and omitted when the statusline did not carry them.
	ModelID string `json:"model_id,omitempty"`
	Effort  string `json:"effort,omitempty"`
}

// AgentInfo describes the agent that owns a peer row, when known.
type AgentInfo struct {
	Type      string `json:"type"` // cc | codex | opencode | proxy
	SessionID string `json:"session_id,omitempty"`
	PeerName  string `json:"peer_name,omitempty"`
	PID       int    `json:"pid,omitempty"`
	ProcStart string `json:"proc_start,omitempty"`
	Inbox     string `json:"inbox,omitempty"`
	Status    string `json:"status,omitempty"`
	Version   string `json:"version"` // ALWAYS present; "" when unknown (spec §4.2)
	// Context is the session's own context usage, looked up by its CC
	// session id at Build time; absent when the daemon has no reading.
	Context *ContextInfo `json:"context,omitempty"`
}

// PeerRecord is one row of GET /api/peers: one per tmux session, plus one
// per live Claude Code registry entry that no session row consumed —
// whether or not that entry's tmux field points into a listed session
// (Peer Address v2 spec §3.4; RowKind tells the two apart).
type PeerRecord struct {
	Host    string `json:"host"`
	HostID  string `json:"host_id"`
	Address string `json:"address"`
	RowKind string `json:"row_kind"` // session | entry | execution
	// ExecutionID and ExecState are an execution row's (RowKind
	// "execution"): its Nexen execution and that execution's state, idle |
	// running | queued. Absent on every other row.
	ExecutionID string `json:"execution_id,omitempty"`
	ExecState   string `json:"exec_state,omitempty"`
	// Ref is the sessionId-derived disambiguator, "_q34psn"; "" when the row
	// has no cc agent. It is the one part of an address that cannot drift, and
	// what Resolve falls back to when a name does.
	Ref string `json:"ref"`
	// Name is the conversation's pdx-assigned virtual name (Peer Address v5,
	// peer mailbox spec §3): "<base>-<ref[1:3]>", fixed for the
	// conversation's life. "" when the row has none — no live entry stands
	// behind it, or none could be assigned — and Address then takes the ref
	// form. The registry name stays in Agent.PeerName, for display only.
	Name string `json:"name,omitempty"`
	// PreviousRefs are the refs this conversation took over from through
	// relays (lead-team-relay spec §8.4): newest first, the whole chain,
	// uncapped. Resolve delivers a bare old ref to the row that lists it
	// when no live row carries it; `pdx peers` prints the newest as
	// "(was _xxxxxx)". Absent (omitempty) for a conversation that never
	// relayed, and on a daemon that predates P5a.
	PreviousRefs []string `json:"previous_refs,omitempty"`
	Title        string   `json:"title"`        // self-declared display name; "" until one is set, and never routed on (spec §4.5)
	TitleSource  string   `json:"title_source"` // user | ""
	TitleRev     int64    `json:"title_rev"`
	SessionCode  string   `json:"session_code"`  // always present
	SessionName  string   `json:"session_name"`  // always present
	TmuxInstance string   `json:"tmux_instance"` // always present
	// TmuxName is the tmux session this row's agent is in, for display only.
	// NOTHING routes on it, and that is the point: its two provenances differ
	// in how much they can be trusted, and RowKind tells them apart.
	//
	//   - row_kind "session": the daemon's live inventory name, so it tracks a
	//     rename immediately.
	//   - row_kind "entry": no session row stands behind it, so this is Claude
	//     Code's registry field, frozen when the agent started and never
	//     refreshed. It can name a session since renamed or gone — which is
	//     exactly v3 spec §2's P1, and exactly why SessionName is NOT set here
	//     and no tier may match on this field.
	//
	// "" when the agent is not in tmux at all.
	TmuxName    string     `json:"tmux_name"`
	Cwd         string     `json:"cwd,omitempty"`
	Agent       *AgentInfo `json:"agent"` // always present, null when none
	Deliverable bool       `json:"deliverable"`
	Reason      string     `json:"reason"` // always present: "" | no_agent | not_cc | inbox_dead | proxy | ambiguous | mailbox_disabled | mailbox_not_native | mailbox_local_only | executions_unavailable
}

// WireAddress renders r's from.address: the bare Ref, or "" when the row has
// no cc agent (Ref == "").
//
// It is ref-based rather than name- or label-based because send.go's
// wireFromRecord puts this string in the outbound from.address: a name-based
// rendering would announce the sender at an address that drifts the moment
// Claude Code re-derives the registry name, and a label-based one at an
// address nothing routes on at all. The ref is the one half of the address
// that cannot move.
func (r PeerRecord) WireAddress() string {
	return r.Ref
}

// TitleInfo is what the title store (Task 3) knows about one conversation:
// the user title ("" ⇒ the conversation has not named itself, and nothing
// is substituted for it) and the title row's revision.
type TitleInfo struct {
	Title string
	Rev   int64
}

// BuildInput is everything the pure join needs: the tmux inventory, the
// agent module's owner resolution, the live Claude Code registry, and the
// set of pids the daemon recognises as its own proxy helpers.
type BuildInput struct {
	HostID, Alias string
	Sessions      []SessionSummary
	Owners        map[string]Owner // by session code; absent ⇒ no owner
	Unresolved    map[string]bool  // codes whose owner lookup did not run
	Entries       []Entry
	ProxyPIDs     map[int]bool         // empty in P1; kept so P3 needs no signature change
	Titles        map[string]TitleInfo // by sessionId; absent ⇒ no title, rev 0
	// TitlesUnavailable says the title snapshot in Titles could NOT be
	// read. Under v3 that costs display only: Titles feeds Title and
	// TitleRev, and nothing else. Every address is built from VirtualNames
	// and RefID(sessionID) — never from this store — so an
	// unreadable title store cannot make a single address wrong, late or
	// ambiguous. The rows simply render without their display names.
	//
	// (Under v2 this flag gated address correctness: a default label was
	// minted from the tmux session name and resolved over the label rows,
	// so an unreadable row could hold the very name another row was about
	// to advertise. D2 removed that input, and Build no longer branches on
	// this field at all. It is kept because it rides on the wire envelope,
	// where it still tells a consumer why the title column is blank.)
	TitlesUnavailable bool
	// Contexts is the last statusline context reading per CC session id
	// (lead-team-relay spec §8.5). Build attaches each to whichever row
	// carries that session id, so two CC panes in one tmux session each
	// show their own usage.
	Contexts map[string]ContextInfo // by CC session id; nil means unknown for every row
	// PreviousRefs is the relay lineage per CC session id (lead-team-relay
	// spec §8.4): the refs that session took over from, newest first. Build
	// copies each onto the row carrying that session id. nil means no
	// lineage is known (no team module, or it could not be read).
	PreviousRefs map[string][]string
	// VirtualNames is the pdx-assigned virtual name per CC session id (peer
	// mailbox spec §3.2). Build puts it on the row pinned to that session's
	// live entry; a session absent here gets the ref-form address.
	VirtualNames map[string]string
	// Executions are the live executions the nex module lists (peer mailbox
	// spec §4.1), each becoming an execution row; MailboxEnabled is whether
	// that engine accepts peer messages, MailboxNative whether it delivers them
	// over Claude Code's own inbox.
	Executions     []execpeers.Row
	MailboxEnabled bool
	MailboxNative  bool
	// ExecutionsUnavailable: Executions could not be read, so a worker's own
	// process is not folded away.
	ExecutionsUnavailable bool
}

// Build joins sessions, owners and registry entries into PeerRecords. It is
// a pure function: deterministic, no I/O.
func Build(in BuildInput) []PeerRecord {
	entriesBySessionID := make(map[string][]Entry, len(in.Entries))
	for _, e := range in.Entries {
		entriesBySessionID[e.SessionID] = append(entriesBySessionID[e.SessionID], e)
	}

	records := make([]PeerRecord, 0, len(in.Sessions)+len(in.Entries))
	consumed := make(map[Entry]bool)

	for _, s := range in.Sessions {
		rec, entry, ok := buildSessionRecord(in, s, entriesBySessionID, consumed)
		records = append(records, rec)
		if ok {
			consumed[entry] = true
		}
	}
	sort.SliceStable(records, func(i, j int) bool {
		if records[i].SessionName != records[j].SessionName {
			return records[i].SessionName < records[j].SessionName
		}
		return records[i].SessionCode < records[j].SessionCode
	})

	entryRecords := buildEntryRecords(in, consumed)
	records = append(records, entryRecords...)
	records = foldExecutions(in, records)
	withholdPossibleWorkers(in, records)

	// Context usage is keyed by CC session id, which every cc Agent carries
	// (full entry info and the owner-only fallback alike), so the lookup is
	// the same for session rows and entry rows.
	for i := range records {
		if a := records[i].Agent; a != nil && a.SessionID != "" {
			if c, ok := in.Contexts[a.SessionID]; ok {
				c := c
				a.Context = &c
			}
			// The lineage rides on the row, not the agent: Resolve decides
			// on PeerRecord fields, and the ref it falls back from lives
			// there too. A copy, so a caller mutating the input map later
			// cannot change a built row.
			if refs := in.PreviousRefs[a.SessionID]; len(refs) > 0 {
				records[i].PreviousRefs = append([]string(nil), refs...)
			}
		}
	}

	return records
}

// withholdPossibleWorkers makes the row of every process that may be a worker
// undeliverable while the executions could not be read. A tmux session's row
// is no exception: it is matched to a process by session id alone, which a
// worker of the same conversation shares.
func withholdPossibleWorkers(in BuildInput, records []PeerRecord) {
	if !in.ExecutionsUnavailable {
		return
	}
	maybe := map[int]bool{}
	for _, e := range in.Entries {
		maybe[e.PID] = e.maybeWorker()
	}
	for i := range records {
		if r := &records[i]; r.Deliverable && r.Agent != nil && maybe[r.Agent.PID] {
			r.Deliverable, r.Reason = false, ReasonExecutionsUnavailable
		}
	}
}

// foldExecutions adds one row per execution and keeps one row per session id
// (peer mailbox spec §4.1): a tmux session row > an execution row > any other
// row. It runs over EVERY row by Agent.SessionID, not over entry rows only:
// the execution's live entry may already have been consumed by a session row,
// and that session row is exactly the one that must win.
//
//   - A session row carrying an execution's session id suppresses the
//     execution row: the conversation was taken back to a terminal, and the
//     execution is on its way out.
//   - Any other cc row carrying it (the execution's own live process, an
//     entry row) is dropped, and its live identity moves onto the execution
//     row, which from then on stands for that process too — so a running
//     execution is still found as the origin of its own `pdx msg send`.
//
// ExecPeers.Rows fails closed on two executions sharing a session id, so
// keeping the first here is only a guard that one sid never gets two rows.
func foldExecutions(in BuildInput, records []PeerRecord) []PeerRecord {
	if len(in.Executions) == 0 {
		return records
	}
	execs := make(map[string]*PeerRecord, len(in.Executions))
	var order []string
	for _, x := range in.Executions {
		if x.SessionID == "" || execs[x.SessionID] != nil {
			continue
		}
		rec := executionRecord(in, x)
		execs[x.SessionID] = &rec
		order = append(order, x.SessionID)
	}
	suppressed := map[string]bool{}
	out := make([]PeerRecord, 0, len(records)+len(order))
	for _, r := range records {
		var x *PeerRecord
		if r.Agent != nil && r.Agent.Type == "cc" {
			x = execs[r.Agent.SessionID]
		}
		switch {
		case x == nil:
			out = append(out, r)
		case r.RowKind == "session":
			suppressed[r.Agent.SessionID] = true
			out = append(out, r)
		default:
			e, a := r.Agent, x.Agent
			a.PID, a.ProcStart, a.Inbox = e.PID, e.ProcStart, e.Inbox
			a.PeerName, a.Status, a.Version = e.PeerName, e.Status, e.Version
		}
	}
	for _, sid := range order {
		if !suppressed[sid] {
			out = append(out, *execs[sid])
		}
	}
	return out
}

// executionRecord is x's row before folding: addressed like any conversation
// (applyIdentity, by its virtual name else its ref), and titled by the title
// the conversation set, else Nexen's (TitleSource stays "": the conversation
// did not set it).
func executionRecord(in BuildInput, x execpeers.Row) PeerRecord {
	rec := PeerRecord{
		Host: in.Alias, HostID: in.HostID, RowKind: RowKindExecution,
		ExecutionID: x.ExecutionID, ExecState: x.State, Cwd: x.Cwd,
		Agent: &AgentInfo{Type: "cc", SessionID: x.SessionID, PID: x.PID},
	}
	rec.Deliverable, rec.Reason = executionDeliverable(in.MailboxEnabled, in.MailboxNative)
	applyIdentity(&rec, in.Alias, in.Titles[x.SessionID], RefID(x.SessionID), in.VirtualNames[x.SessionID])
	if rec.Title == "" {
		rec.Title = x.Title
	}
	return rec
}

// executionDeliverable is the one place an execution row's deliverability is
// decided. Spec §4.1: deliverable exactly when the engine's mailbox is on
// and native.
func executionDeliverable(mailboxEnabled, mailboxNative bool) (bool, string) {
	if !mailboxEnabled {
		return false, ReasonMailboxDisabled
	}
	if !mailboxNative {
		return false, ReasonMailboxNotNative
	}
	return true, ""
}

// preferCwd sets rec.Cwd to the first non-empty candidate: the CC session's
// own cwd (registry, which follows EnterWorktree), then the hook-reported
// frame cwd, then the tmux session_path already in rec.Cwd (spec §8.6).
func preferCwd(rec *PeerRecord, candidates ...string) {
	for _, c := range candidates {
		if c != "" {
			rec.Cwd = c
			return
		}
	}
}

// buildSessionRecord implements rules 2-4 for one tmux session. When rule 4
// resolves the session to exactly one live entry (the single candidate, or
// the unique pane-tiebreak winner), it returns that Entry with ok=true so
// Build can exclude it from the outside-tmux rows (rule 5): a consumed
// entry never also produces an entry row.
//
// consumed is the set of entries already claimed by an EARLIER session row
// (Build calls this once per session in list order, growing consumed as it
// goes). If the entry this call would otherwise select is already in
// consumed — two sessions whose owners resolved to the same SessionID, e.g.
// a pane that moved mid-request — it is NOT selected here: the row falls
// back to the owner-only agent with Deliverable=false, Reason="ambiguous",
// exactly as when no unique candidate exists at all. This guarantees an
// entry is consumed by at most one session row, ever, regardless of how
// many sessions' owners happen to name it.
func buildSessionRecord(in BuildInput, s SessionSummary, entriesBySessionID map[string][]Entry, consumed map[Entry]bool) (rec PeerRecord, consumedEntry Entry, ok bool) {
	rec = PeerRecord{
		Host:         in.Alias,
		HostID:       in.HostID,
		Address:      in.Alias + "/tmux:" + s.Name,
		RowKind:      "session",
		SessionCode:  s.Code,
		SessionName:  s.Name,
		TmuxName:     s.Name,
		TmuxInstance: s.TmuxInstance,
		Cwd:          s.Cwd,
	}

	if in.Unresolved[s.Code] {
		return rec, Entry{}, false // Agent nil, Reason "", Deliverable false
	}

	owner, hasOwner := in.Owners[s.Code]
	if !hasOwner {
		rec.Reason = "no_agent"
		return rec, Entry{}, false
	}

	if owner.AgentType != "cc" {
		rec.Agent = &AgentInfo{
			Type:      owner.AgentType,
			SessionID: owner.SessionID,
			Status:    owner.Status,
			Version:   "",
		}
		rec.Reason = "not_cc"
		preferCwd(&rec, owner.Cwd)
		return rec, Entry{}, false
	}

	// From here the owner IS a cc conversation, so every remaining branch
	// sets a cc Agent (full entry info, or the owner-only fallback) and
	// calls applyIdentity to render Ref/Title/Address (v4 spec §5.3).
	//
	// Every branch, fallbacks included, passes RefID(owner.SessionID) with no
	// special case and no population to consult: the ref is a pure function of
	// the conversation's own id, so an inbox_dead row, an ambiguous row and a
	// deliverable row all carry the same ref for the same conversation by
	// construction rather than by agreeing on a shared lookup.
	//
	// What DOES differ between them is the virtual name. Only a branch that
	// pinned the row to exactly one live entry passes one; the fallbacks pass
	// "", which is why their addresses take the ref form (§5.2).

	var candidates []Entry
	for _, e := range entriesBySessionID[owner.SessionID] {
		if !(e.IsProxy || in.ProxyPIDs[e.PID]) {
			candidates = append(candidates, e)
		}
	}

	switch len(candidates) {
	case 0:
		rec.Agent = ownerFallbackAgent(owner)
		preferCwd(&rec, owner.Cwd)
		rec.Reason = "inbox_dead"
		applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), "")
		return rec, Entry{}, false
	case 1:
		if consumed[candidates[0]] {
			rec.Agent = ownerFallbackAgent(owner)
			preferCwd(&rec, owner.Cwd)
			rec.Reason = "ambiguous"
			applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), "")
			return rec, Entry{}, false
		}
		rec.Agent = agentInfoFromEntry(candidates[0])
		preferCwd(&rec, candidates[0].Cwd, owner.Cwd)
		rec.Deliverable = true
		applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), in.VirtualNames[owner.SessionID])
		return rec, candidates[0], true
	default:
		var paneMatches []Entry
		for _, c := range candidates {
			if c.TmuxPaneID() == owner.TmuxPaneID {
				paneMatches = append(paneMatches, c)
			}
		}
		if len(paneMatches) == 1 {
			if consumed[paneMatches[0]] {
				rec.Agent = ownerFallbackAgent(owner)
				preferCwd(&rec, owner.Cwd)
				rec.Reason = "ambiguous"
				applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), "")
				return rec, Entry{}, false
			}
			rec.Agent = agentInfoFromEntry(paneMatches[0])
			preferCwd(&rec, paneMatches[0].Cwd, owner.Cwd)
			rec.Deliverable = true
			applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), in.VirtualNames[owner.SessionID])
			return rec, paneMatches[0], true
		}
		rec.Agent = ownerFallbackAgent(owner)
		preferCwd(&rec, owner.Cwd)
		rec.Reason = "ambiguous"
		applyIdentity(&rec, in.Alias, in.Titles[owner.SessionID], RefID(owner.SessionID), "")
		return rec, Entry{}, false
	}
}

// applyIdentity fills Ref/Name/Title/TitleSource/TitleRev/Address for a row
// whose agent is a cc conversation. It is the single writer of those fields,
// which is what makes the spec's invariant table checkable in one place.
//
// The address has two forms (Peer Address v5): the conversation's virtual
// name gives "<host>/<name>", no virtual name gives "<host>/<ref>". The
// registry name is not an input any more — it changes every time Claude Code
// starts. A virtual name that fails RoutableName is treated as none, so a row
// is never left holding an address that cannot be typed back in.
//
// It does NOT touch Reason, and must not. Reason says why a row cannot be
// DELIVERED to — "" | no_agent | not_cc | inbox_dead | proxy | ambiguous —
// and an unroutable name does not stop delivery: the row is reachable by its
// ref, which is exactly what its address already shows. Writing an addressing
// fact there broke the invariant Deliverable == true <=> Reason == "" that
// cmd/pdx's deliverableField and the SPA's PEER_REASONS both read, and since
// deliverableField renders "yes" for any deliverable row, the value could
// never have reached a screen anyway.
//
// vname is the virtual name. The owner-fallback callers pass "" — no live
// entry stands behind those rows, so they have no name to offer, and the ref
// form matches their being unreachable anyway.
//
// info.Rev is carried straight through: it is still the TITLE's revision. It
// does not imply an address change.
func applyIdentity(rec *PeerRecord, alias string, info TitleInfo, ref, vname string) {
	rec.Ref = ref
	if info.Title != "" {
		rec.Title, rec.TitleSource = info.Title, TitleSourceUser
	} else {
		rec.Title, rec.TitleSource = "", ""
	}
	rec.TitleRev = info.Rev
	if RoutableName(vname) {
		rec.Name = vname
		rec.Address = alias + "/" + vname
		return
	}
	rec.Name = ""
	rec.Address = alias + "/" + ref
}

// ownerFallbackAgent builds the reduced AgentInfo used when a cc owner's
// session cannot be pinned to exactly one live registry entry
// (inbox_dead / ambiguous).
func ownerFallbackAgent(owner Owner) *AgentInfo {
	return &AgentInfo{
		Type:      "cc",
		SessionID: owner.SessionID,
		Status:    owner.Status,
		Version:   "",
	}
}

// agentInfoFromEntry builds the full AgentInfo for a resolved live entry.
func agentInfoFromEntry(e Entry) *AgentInfo {
	return &AgentInfo{
		Type:      "cc",
		SessionID: e.SessionID,
		PeerName:  e.Name,
		PID:       e.PID,
		ProcStart: e.ProcStart,
		Inbox:     e.Inbox,
		Status:    e.Status,
		Version:   e.Version,
	}
}

// EntryRecord is the row of one live registry entry that no session row
// consumed (Peer Address v2 spec §3.4). Task 7 also uses it to answer
// whoami/claim/release straight from the validated entry and title row, so
// the address it renders must be identical to the listing's: a proxy entry
// keeps the unresolvable "alias/cc:<name>" form (unchanged from rule 5); a
// live cc entry gets the same address applyIdentity gives a session row,
// derived from the session's virtual name (vname, "" for none) and sessionId.
//
// It takes no population argument: the ref is RefID(e.SessionID) and the
// virtual name comes from the one store every caller shares, so a self route
// answering from one validated entry and the listing building from the whole
// registry cannot disagree about the caller's own address (v4 spec §5.3).
func EntryRecord(alias, hostID string, e Entry, proxy bool, info TitleInfo, vname string) PeerRecord {
	agent := agentInfoFromEntry(e)
	rec := PeerRecord{
		Host: alias, HostID: hostID, RowKind: "entry",
		TmuxName: e.TmuxSessionName(),
		Cwd:      e.Cwd, Agent: agent, Deliverable: true,
	}
	if proxy {
		agent.Type = "proxy"
		agent.Status = "proxy"
		rec.Address = alias + "/cc:" + e.Name
		rec.Deliverable = false
		rec.Reason = "proxy"
		return rec
	}
	applyIdentity(&rec, alias, info, RefID(e.SessionID), vname)
	return rec
}

// entryCandidate pairs a built entry record with the sort keys (sorted by
// PeerName, ties by PID) that live on the source entry rather than the
// record itself.
type entryCandidate struct {
	rec      PeerRecord
	peerName string
	pid      int
}

// buildEntryRecords implements the entry-row rule (Peer Address v2 spec
// §3.4, plan delta over rule 5): EVERY live entry no session row already
// consumed (as the single candidate, or the unique pane-tiebreak winner,
// for some session) gets its own row — whether or not its tmux field
// points into a listed session; a proxy entry's row is EntryRecord's
// unresolvable "cc:<name>" form. A consumed entry never also produces an
// entry row, so each entry appears exactly once across the whole output.
func buildEntryRecords(in BuildInput, consumed map[Entry]bool) []PeerRecord {
	var candidates []entryCandidate
	for _, e := range in.Entries {
		if consumed[e] {
			continue
		}
		rec := EntryRecord(in.Alias, in.HostID, e, e.IsProxy || in.ProxyPIDs[e.PID], in.Titles[e.SessionID], in.VirtualNames[e.SessionID])
		candidates = append(candidates, entryCandidate{rec: rec, peerName: e.Name, pid: e.PID})
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].peerName != candidates[j].peerName {
			return candidates[i].peerName < candidates[j].peerName
		}
		return candidates[i].pid < candidates[j].pid
	})

	out := make([]PeerRecord, 0, len(candidates))
	for _, c := range candidates {
		out = append(out, c.rec)
	}
	return out
}
