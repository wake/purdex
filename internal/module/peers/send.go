package peers

// POST /api/peers/send (spec §4.4): the sending daemon's endpoint. A local
// admin caller (pdx msg send inside a Claude Code session) names a peer
// address and its own inbox socket; this daemon attributes the origin to a
// live, non-proxy row of its own inventory, fetches the target host's
// inventory with that host's outbound token, resolves the session name to
// one deliverable tuple, records the attempt, and forwards a
// DeliverRequest to the remote daemon. Only the resolved tuple travels;
// the receiver re-verifies it (deliver.go).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptrace"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/middleware"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/store"
)

// maxSendBodyBytes bounds the /send request body: MaxTextBytes of text
// plus the envelope, with generous headroom for JSON escaping.
const maxSendBodyBytes = 1 << 20

// peerNotFoundHint is appended to the peer_not_found detail for an
// address that matched no row.
//
// This hint has now been wrong twice, in opposite directions, and the
// history is the reason it is worth this much comment.
//
// Before v3 it said a session is addressed by its tmux session name "not by
// a _xxxxxx label" — the exact inverse of v3, where the address IS the
// "_xxxxxxxx" canonical id. v3 corrected it by naming the canonical id and
// saying plainly that a label never addresses. v4 then made THAT half wrong
// too: the everyday address head is the session's registry name, and no
// eight-digit form is minted any more, so a reader following the v3 hint
// went looking for a string nothing can produce.
//
// What survived both rewrites is the clause about the self-declared name
// (now `title`), which has never addressed anything and still does not.
// What keeps breaking is any sentence that names one form as "the" address.
// So this version names all three and ranks them, rather than picking one.
//
// The wire "error" code is unchanged: anything matching on peer_not_found
// is unaffected.
//
// 2026-10-06: a ref changes on /clear (lead-team-relay spec M3).
// 2026-10-07 (P5a): a relay keeps the old ref reachable through the
// lineage (spec §8.4), so the hint says "renames and relays"; a manual
// /clear still does not.
// 2026-10-08 (Peer Address v5, peer mailbox spec §3): <name> is the virtual
// name pdx assigned, fixed for the conversation's life and inherited through
// relays; "the session's own name" — Claude Code's, which changes on every
// start — was about to become the third backwards teaching, so the hint now
// names it as the string that does NOT route. A typed registry name of a live
// row gets its virtual address suggested (registryNameSuggestion).
const peerNotFoundHint = "an address is `<host>/<name>`, where <name> is the name pdx gave the conversation — not Claude Code's own session name, which changes on every start, and not the title it calls itself; add its ref as `<host>/<name> [<ref>]` when two conversations share a name, or use `<host>/_<ref>` alone; both survive renames and relays (a manual /clear starts a new conversation) — run `pdx peers --all` for the current addresses, or `pdx msg whoami` for your own"

// maxNameSuggestions bounds registryNameSuggestion's list: rows can be a
// remote's, and a hostile one could hold a thousand rows of one name.
const maxNameSuggestions = 3

// registryNameSuggestion is the migration hint of spec §3.3: when the typed
// session is the registry name of live rows that carry a virtual name, it
// answers "did you mean <alias>/<name>?" naming them (sorted, deduplicated,
// at most maxNameSuggestions); "" otherwise. It only suggests: the registry
// name stays unroutable, and the operator decides. A row's Name is routable
// by construction (applyIdentity, remoteName), so nothing echoed here is
// text a remote could shape beyond that grammar.
func registryNameSuggestion(rows []ipeers.PeerRecord, session, alias string) string {
	if !ipeers.RoutableName(session) {
		return ""
	}
	seen := map[string]bool{}
	var addrs []string
	for _, r := range rows {
		if ipeers.NameAddressable(r) && r.Agent.PeerName == session && ipeers.RoutableName(r.Name) && !seen[r.Name] {
			seen[r.Name] = true
			addrs = append(addrs, alias+"/"+r.Name)
		}
	}
	if len(addrs) == 0 {
		return ""
	}
	sort.Strings(addrs)
	if len(addrs) > maxNameSuggestions {
		addrs = addrs[:maxNameSuggestions]
	}
	return "did you mean " + strings.Join(addrs, " or ") + "?"
}

// maxDeliverRespBytes caps a remote daemon's /deliver answer: a
// DeliverResponse or an APIError is a few hundred bytes at most, and the
// body is attacker-controlled (any configured peer host).
const maxDeliverRespBytes = 64 << 10

// newDeliverClient returns the *http.Client used for every outbound
// /deliver call: InterDaemonTimeout end to end, and redirects are never
// followed, so the bearer it carries cannot be replayed to another host.
func newDeliverClient() *http.Client {
	return &http.Client{
		Timeout: ipeers.InterDaemonTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// postDeliver POSTs req as JSON to <baseURL>/api/peers/deliver with
// "Authorization: Bearer <bearer>" and reads at most maxDeliverRespBytes of
// the answer. 200 ⇒ (resp, nil, nil). Any other status (every 3xx
// included, since redirects are never followed) ⇒ (zero, &RemoteError{
// Status, Error, Detail}, nil), the code and detail taken from an APIError
// body when one decodes, scrubbed of bearer and bounded (boundRemote) since
// they are the remote's text, else Error "http_<code>". A transport failure (including
// the client timeout), an oversized body or an undecodable 200 body ⇒
// (zero, nil, err). A 200 body decodes only when it is a DeliverResponse
// this daemon would itself produce: Result ∈ {delivered,
// delivery_uncertain} and EffectiveMode a non-empty valid mode — those
// two fields go into an audit row and a SendResponse verbatim, so
// anything else is a decode error (bounded text), never a response.
func postDeliver(ctx context.Context, client *http.Client, baseURL, bearer string, req ipeers.DeliverRequest) (ipeers.DeliverResponse, *ipeers.RemoteError, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("encode request: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/peers/deliver", bytes.NewReader(body))
	if err != nil {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("build request: %w", err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+bearer)
	httpReq.Header.Set("Content-Type", "application/json")

	// Whether the request went out in full decides what a later failure means (DeliveryUncertainError).
	var wrote atomic.Bool
	httpReq = httpReq.WithContext(httptrace.WithClientTrace(httpReq.Context(), &httptrace.ClientTrace{
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				wrote.Store(true)
			}
		},
	}))
	failed := func(err error) error {
		if wrote.Load() {
			return &DeliveryUncertainError{Err: err}
		}
		return err
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return ipeers.DeliverResponse{}, nil, failed(err)
	}
	defer resp.Body.Close()

	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxDeliverRespBytes+1))
	// A status line other than 200 already says the receiver refused: that is known whether or not the rest of its body arrives,
	// so only a failure to get a 200 answer through is uncertain.
	if readErr != nil && resp.StatusCode == http.StatusOK {
		return ipeers.DeliverResponse{}, nil, failed(fmt.Errorf("read response body: %w", readErr))
	}
	if resp.StatusCode != http.StatusOK {
		// The status line is the refusal; the body only names it, and is read when it arrived whole and within the cap.
		remote := &ipeers.RemoteError{Status: resp.StatusCode, Error: fmt.Sprintf("http_%d", resp.StatusCode)}
		var ae ipeers.APIError
		if readErr == nil && len(raw) <= maxDeliverRespBytes && json.Unmarshal(raw, &ae) == nil && ae.Error != "" {
			// The receiver holds bearer (it is its inbound token) and can
			// echo it in either field (#1152).
			remote.Error = boundRemote(ae.Error, bearer)
			remote.Detail = boundRemote(ae.Detail, bearer)
		}
		return ipeers.DeliverResponse{}, remote, nil
	}
	if len(raw) > maxDeliverRespBytes {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("response body exceeds %d bytes", maxDeliverRespBytes)
	}

	var out ipeers.DeliverResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("decode response: %w", err)
	}
	if out.Result != ipeers.ResultDelivered && out.Result != ipeers.ResultDeliveryUncertain {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("decode response: unexpected result %q", boundRemote(out.Result, bearer))
	}
	if _, err := ipeers.ValidateMode(out.EffectiveMode); err != nil || out.EffectiveMode == "" {
		return ipeers.DeliverResponse{}, nil, fmt.Errorf("decode response: unexpected effective_mode %q", boundRemote(out.EffectiveMode, bearer))
	}
	return out, nil, nil
}

// findOrigin picks the inventory row the caller presented as its own: a
// deliverable cc agent whose inbox is exactly inbox. Proxy rows (this
// daemon's own helpers, or another daemon's recognised via IsProxy) have
// Agent.Type "proxy" and are never deliverable, so they never qualify.
// candidate reports whether any row carried that inbox at all: false
// means the inventory says nothing about it, which — in a partial
// inventory — is not a verdict (handleSend step 4).
func findOrigin(records []ipeers.PeerRecord, inbox string) (rec ipeers.PeerRecord, ok, candidate bool) {
	for _, rec := range records {
		a := rec.Agent
		if a == nil || a.Inbox != inbox {
			continue
		}
		candidate = true
		// An execution row that took over this inbox's live entry (peer
		// mailbox spec §4.1) is the running execution itself: an origin,
		// though nothing is delivered to it over a socket. So is a process that
		// may be one while the executions cannot be listed.
		if a.Type == "cc" && (rec.Deliverable || rec.RowKind == ipeers.RowKindExecution || rec.Reason == ipeers.ReasonExecutionsUnavailable) {
			return rec, true, true
		}
	}
	return ipeers.PeerRecord{}, false, candidate
}

// wireFromRecord builds the sender's wire identity from its origin row:
// the v1 fields (the tmux session name when the session is inside tmux,
// "cc:<peer_name>" otherwise — spec §4.4 from-name, still sent for a v1
// receiver) plus the address, "<canonical>:<suffix>", which a v2 receiver
// names the sender's helper after.
//
// AddressRev is 0, always, and is NOT rec.TitleRev (spec §4.4). TitleRev
// still counts how many times this conversation has set its title, but a
// v3 address is derived from the sessionId and cannot move: putting the
// title's revision in the ADDRESS's revision claims a change that never
// happened. The field stays on the wire because v2 senders still populate
// it, and deliver.go's stale-rev guard still protects against a v2 peer's
// address changing — for a v3 origin that path is simply never armed.
func wireFromRecord(hostID string, rec ipeers.PeerRecord, declaredMode string) ipeers.WireFrom {
	sessionName := rec.SessionName
	if sessionName == "" {
		sessionName = "cc:" + rec.Agent.PeerName
	}
	return ipeers.WireFrom{
		HostID:         hostID,
		AgentSessionID: rec.Agent.SessionID,
		PID:            rec.Agent.PID,
		ProcStart:      rec.Agent.ProcStart,
		PeerName:       rec.Agent.PeerName,
		SessionName:    sessionName,
		DeclaredMode:   declaredMode,
		Address:        rec.WireAddress(),
		AddressRev:     0,
	}
}

// handleSend serves POST /api/peers/send. The step order is the contract
// (Task 8): everything before the audit insert (steps 1–6) is a caller
// error, configuration state, or a resolution failure and is logged rather
// than audited; the insert (step 7) precedes the outbound call (step 8),
// whose every outcome is recorded.
func (m *Module) handleSend(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	started := time.Now()

	// 1. Admin only (the auth layer's HostRoutePolicy already refuses a host
	// principal here; enforced again in depth).
	principal, ok := middleware.PrincipalFrom(r.Context())
	if !ok || principal.Kind != middleware.PrincipalAdmin {
		writeWireError(w, http.StatusForbidden, ipeers.APIError{Error: ipeers.ErrForbidden, Detail: "send is admin-only"})
		return
	}
	if m.stopCtx.Err() != nil {
		writeWireError(w, http.StatusServiceUnavailable, ipeers.APIError{Error: ipeers.ErrNotReady, Detail: "daemon is stopping"})
		return
	}
	refuseUnaudited := func(status int, code, detail string) {
		m.logf("peers: send refused (%s): %s", code, detail)
		writeWireError(w, status, ipeers.APIError{Error: code, Detail: detail})
	}

	// 2. Decode and validate.
	var req ipeers.SendRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSendBodyBytes)).Decode(&req); err != nil {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrBadRequest, "invalid JSON body: "+err.Error())
		return
	}
	if err := ipeers.ValidateText(req.Text); err != nil {
		refuseUnaudited(http.StatusBadRequest, ipeers.ValidationCode(err), err.Error())
		return
	}
	mode, err := ipeers.ValidateMode(req.Mode)
	if err != nil {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrBadMode, err.Error())
		return
	}
	host, session, ok := ipeers.SplitAddress(req.To)
	if !ok {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrBadAddress, "to must be <host>/<session>")
		return
	}
	if req.OriginInbox == "" {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrOriginUnknown, "origin_inbox is empty (CLAUDE_CODE_MESSAGING_SOCKET unset?)")
		return
	}

	// 3. The host segment decides the branch, and nothing more: the local
	// branch is DECIDED here but TAKEN at step 5, because the frame it
	// writes needs the origin, which step 4 is what attributes (spec §4.1).
	//
	// L1 deleted the local_target refusal: an address this daemon mints and
	// prints must be one it can also resolve, and `pdx peers` prints local
	// rows. A local target has no config entry, no token and no URL — so the
	// entry lookup, host_unknown and host_unverified are skipped rather than
	// answered, and targetAlias/targetHostID come from this host's own
	// snapshot. Every read of `entry` after this point is on a branch only a
	// remote target reaches.
	snap := m.configSnapshot()
	isLocal := ipeers.HostMatches(host, snap.alias, snap.hostID)
	var entry config.PeerHost
	if !isLocal {
		found := false
		for _, h := range snap.hosts {
			if ipeers.HostMatches(host, h.Alias, h.HostID) {
				entry, found = h, true
				break
			}
		}
		if !found {
			refuseUnaudited(http.StatusNotFound, ipeers.ErrHostUnknown, fmt.Sprintf("no peer host %q", host))
			return
		}
		if entry.Token == "" || entry.HostID == "" {
			refuseUnaudited(http.StatusConflict, ipeers.ErrHostUnverified, fmt.Sprintf("host %q has no verified outbound route; run pdx peers host set-token", entry.Alias))
			return
		}
	}

	targetAlias, targetHostID := entry.Alias, entry.HostID
	if isLocal {
		targetAlias, targetHostID = snap.alias, snap.hostID
	}

	// 4. The origin: the caller's own session, attributed by its inbox.
	// Peer Address v2 gives every live, non-proxy registry entry its own
	// entry row (spec §3.4) whether or not its tmux session is listed, so
	// a live origin always has SOME row naming its inbox even when its
	// tmux session's owner lookup failed or never ran — the old "no row
	// while partial" premise no longer holds, and a bare label-store
	// failure (spec §3.3's Partial trigger that hides no rows at all) is
	// certainly not this caller's trouble. Only an alive-but-undecodable
	// registry file (Diagnosis.BlockingUnknown) can hide the very row a
	// candidate search would otherwise find — the file that failed to
	// decode could be the origin's own — so that is the one case answered
	// 503 not_ready (retryable), never origin_unknown, which the CLI
	// reports as a verdict.
	local := m.localEnvelope(r.Context(), snap.hostID, snap.alias)
	if !local.OK {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrOriginUnknown, "local inventory unavailable: "+local.Error)
		return
	}
	origin, ok, candidate := findOrigin(local.Peers, req.OriginInbox)
	if !ok {
		if !candidate && len(local.UnknownRegistryFiles) > 0 {
			refuseUnaudited(http.StatusServiceUnavailable, ipeers.ErrNotReady, "local inventory has an unresolved registry file; retry")
			return
		}
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrOriginUnknown, "origin_inbox is not a live, deliverable Claude Code session on this host")
		return
	}
	from := wireFromRecord(snap.hostID, origin, mode)

	// 5. The inventory to resolve over.
	//
	// Local: step 4's envelope IS it. No fetch — there is no second daemon
	// to ask — and no normalizeRemoteRows: that function exists to force an
	// untrusted peer's self-reported host onto the entry we authenticated,
	// and these rows are this daemon's own. Re-stamping them would be
	// laundering nothing through a function whose whole purpose is distrust
	// (spec §4.1).
	//
	// Remote: the peer's snapshot, with the entry's token, at the entry's
	// URL. Whatever the rows claim about their host, they are normalised to
	// the entry (P2 #5); the envelope must name the entry's host_id.
	var (
		rows  []ipeers.PeerRecord
		rsnap ipeers.ResolveSnapshot
	)
	if isLocal {
		rows = local.Peers
		rsnap = ipeers.ResolveSnapshot{
			Partial:               local.Partial,
			RegistryIncomplete:    len(local.UnknownRegistryFiles) > 0,
			LineageUnavailable:    local.LineageUnavailable,
			ExecutionsUnavailable: local.ExecutionsUnavailable,
		}
		var aliasesOK bool
		rsnap.Aliases, rsnap.AliasSessions, aliasesOK = m.aliasMap(r.Context())
		if !aliasesOK { // without the alias table a miss proves nothing: not_ready, never a fallback to a tmux name
			rsnap.Partial = true
		}
	} else {
		remoteRefused := func(text string) {
			writeWireError(w, http.StatusBadGateway, ipeers.APIError{
				Error:  ipeers.ErrRemoteError,
				Detail: "fetching the peer inventory failed",
				Remote: &ipeers.RemoteError{Status: 0, Error: text},
			})
		}
		fetchCtx, cancelFetch := context.WithTimeout(r.Context(), remoteFetchTimeout)
		env, err := m.fetch(fetchCtx, m.client, entry.URL, entry.Token)
		cancelFetch()
		if err != nil {
			// The error may carry the remote's own text (an HTTP status line
			// is fine; a body-derived decode error is not): redacted of the
			// entry's token and bounded everywhere (#1152).
			text := boundRemote(err.Error(), entry.Token)
			m.logf("peers: send to %q: fetch inventory: %s", targetAlias, text)
			remoteRefused(text)
			return
		}
		if env.HostID != targetHostID {
			got := boundRemote(env.HostID, entry.Token)
			m.logf("peers: send to %q: host_id mismatch: got %s", targetAlias, got)
			remoteRefused("host_id mismatch: got " + got)
			return
		}
		if !env.OK {
			text := boundRemote(env.Error, entry.Token)
			m.logf("peers: send to %q: peer inventory not ok: %s", targetAlias, text)
			remoteRefused("peer: " + text)
			return
		}
		// Every string field of a remote row is the peer's text, and the
		// resolve arm echoes some of them back — an ambiguous refusal's
		// candidates (address, cwd, agent name) and the name-mismatch
		// detail (the ref's current name). Scrub the entry's token from
		// them before anything reads them, as fetchHostResult does (#1152),
		// and again once the addresses are built: "tmux:" and a session name
		// can spell a token neither part holds (#4363).
		for i := range env.Peers {
			redactRecord(&env.Peers[i], entry.Token)
		}
		rows = normalizeRemoteRows(env.Peers, targetAlias, targetHostID, env.AddressVersion)
		for i := range rows {
			redactRecord(&rows[i], entry.Token)
		}
		rsnap = ipeers.ResolveSnapshot{
			Partial:               env.Partial,
			RegistryIncomplete:    len(env.UnknownRegistryFiles) > 0,
			LineageUnavailable:    env.LineageUnavailable,
			ExecutionsUnavailable: env.ExecutionsUnavailable,
		}
	}

	// 6. Resolve the session part over those rows (Peer Address v2 spec
	// §3.2), under the snapshot flags of whichever inventory they came
	// from: Partial as reported, and RegistryIncomplete whenever it named
	// an alive-but-undecodable registry file — the one Partial cause that
	// can hide a whole live process, under which even a single label hit is
	// not_ready (spec §3.2, X1). A local inventory gets no dispensation
	// here: being this daemon's own does not make a partial one complete.
	target, err := ipeers.Resolve(rows, session, rsnap)
	if err != nil {
		var amb *ipeers.AmbiguousError
		switch {
		case errors.As(err, &amb):
			candidates := make([]ipeers.AmbiguousCandidate, 0, len(amb.Candidates))
			for _, c := range amb.Candidates {
				cand := ipeers.AmbiguousCandidate{Address: c.Address, Ref: c.Ref, Cwd: c.Cwd}
				// Tier 2 (a bare tmux session name) can match a row with
				// no agent at all, so this is not the tier-1 guarantee.
				if c.Agent != nil {
					cand.AgentName, cand.PID = c.Agent.PeerName, c.Agent.PID
				}
				candidates = append(candidates, cand)
			}
			m.logf("peers: send refused (%s): %q on %q has %d candidates", ipeers.ErrAmbiguous, session, targetAlias, len(candidates))
			writeWireError(w, http.StatusConflict, ipeers.APIError{Error: ipeers.ErrAmbiguous, Detail: err.Error(), Candidates: candidates})
		case errors.Is(err, ipeers.ErrResolveNotReady):
			detail := fmt.Sprintf("peer inventory on %q is partial; retry, or address the tmux session as tmux:<name>", targetAlias)
			m.logf("peers: send refused (%s): %s", ipeers.ErrNotReady, detail)
			writeWireError(w, http.StatusServiceUnavailable, ipeers.APIError{Error: ipeers.ErrNotReady, Detail: detail, Partial: true}) // refuseUnaudited cannot set Partial
		case errors.Is(err, ipeers.ErrRemoteTooOld):
			// A version mismatch, not a bad address: the peer host still
			// runs a pre-v3 daemon, so nothing the caller types can
			// resolve there. 409 rather than 404 because the request was
			// well formed and the target host's state is what refuses it,
			// and a code of its own rather than peer_not_found because the
			// two prescribe opposite actions — "check the address" would
			// send the operator looking for a fault on the wrong host.
			refuseUnaudited(http.StatusConflict, ipeers.ErrCodeRemoteTooOld,
				fmt.Sprintf("%q: %s", targetAlias, err.Error()))
		case errors.Is(err, ipeers.ErrNameMismatch):
			// The combined form `<name> [<ref>]` whose name is not the
			// ref's current name (spec §5.4). 409 like the ambiguous and
			// too-old arms above, because all three mean "your address was
			// understood and refused" — not "not found", which is what the
			// default arm below would have said while throwing away the
			// only three facts that matter here. err.Error() names the
			// typed name, the ref and the name that ref answers to now,
			// and it is passed through whole: an operator deciding
			// between "the peer renamed itself" and "someone handed me a
			// doctored address" has nothing else to decide it with.
			refuseUnaudited(http.StatusConflict, ipeers.ErrCodeNameMismatch,
				fmt.Sprintf("%q: %s", targetAlias, err.Error()))
		case errors.Is(err, ipeers.ErrLegacyCC):
			refuseUnaudited(http.StatusNotFound, ipeers.ErrPeerNotFound, err.Error())
		default:
			head := fmt.Sprintf("no session %q on %q", session, targetAlias)
			if s := registryNameSuggestion(rows, session, targetAlias); s != "" {
				head += "; " + s
			}
			refuseUnaudited(http.StatusNotFound, ipeers.ErrPeerNotFound, head+"; "+peerNotFoundHint)
		}
		return
	}
	if !target.Deliverable || target.Agent == nil || target.Agent.Type != "cc" {
		// Reason is the remote's text: bounded before it is echoed or logged.
		reason := boundRemote(target.Reason, entry.Token)
		if reason == "" {
			reason = "not a deliverable Claude Code session"
		}
		if reason == ipeers.ReasonMailboxNotNative {
			reason += ": " + notNativeHint
		}
		if reason == ipeers.ReasonExecutionsUnavailable {
			refuseUnaudited(http.StatusServiceUnavailable, ipeers.ErrNotReady, reason+": that session may be a worker, and its host could not list its workers just now; retry")
			return
		}
		refuseUnaudited(http.StatusConflict, ipeers.ErrNotDeliverable, reason)
		return
	}
	// A worker on this host is reached through its mailbox (send_execution.go). Waking one costs a turn, which a notice of the daemon's
	// own is not worth, and a worker could not act on it.
	toExecution := isLocal && target.RowKind == ipeers.RowKindExecution
	if toExecution && isInProcess(r.Context()) {
		refuseUnaudited(http.StatusConflict, ipeers.ErrNotDeliverable, "a notice from the daemon does not wake a worker")
		return
	}
	// Sending to yourself (spec §4.5). Refused rather than delivered because
	// the frame would arrive labelled as being from its own receiver, with
	// that receiver's own socket as the reply address, and a native reply
	// travels that socket without touching pdx — neither HopChain nor the
	// pair limit is in the path of the loop.
	//
	// The comparison is the identity tuple the rest of the bridge routes
	// on, NOT the typed address: `pdx msg whoami` prints a name form and a
	// ref form of one session, and a string check would refuse whichever
	// the caller happened to type and deliver the other.
	//
	// Gated on isLocal, which is L7's own scope ("a local send to the origin
	// itself") and step 6b's column in the §3 table. The tuple is three
	// host-local facts, so on a remote row it does not mean "this caller" at
	// all: a restored home directory or a cloned machine reproduces a
	// session id and a pid elsewhere, and in any case the remote's tuple is
	// self-reported. Ungated, a legitimate remote send to such a row is
	// refused self_target instead of taking the remote path.
	//
	// Placed AFTER the deliverable guard, not before it, which is what
	// "after Resolve" most obviously reads as: a tier-4 or tmux: match
	// resolves to a row with no agent at all, so reading target.Agent one
	// line earlier turns a not_deliverable refusal into a nil dereference.
	// origin.Agent needs no such guard — findOrigin only ever returns a row
	// whose Agent is non-nil and of type "cc" (send.go, findOrigin).
	if isLocal && !isSelfNotice(r.Context()) &&
		origin.Agent.SessionID == target.Agent.SessionID &&
		origin.Agent.PID == target.Agent.PID &&
		origin.Agent.ProcStart == target.Agent.ProcStart {
		refuseUnaudited(http.StatusBadRequest, ipeers.ErrSelfTarget,
			"the address resolves to this session; a message to yourself has nowhere to go")
		return
	}
	to := ipeers.WireTo{AgentSessionID: target.Agent.SessionID, PID: target.Agent.PID, ProcStart: target.Agent.ProcStart}
	toAddress := target.Address
	if toAddress == "" { // normalizeRemoteRows blanks an address that does not parse
		toAddress = targetAlias + "/" + session
	}

	// 7. The outbound request, validated here against the same wire
	// contract the receiver enforces, so a tuple the remote reported in a
	// shape the receiver would refuse (or an origin label over the limit)
	// is a local 400 with nothing recorded and no msg_id sent. The
	// validation error may quote remote text (a proc_start that does not
	// parse), so it is bounded. Then the audit row: a fresh msg_id per
	// attempt (a reused id would be refused as a duplicate by the
	// receiver), recorded before anything leaves this host.
	dreq := ipeers.DeliverRequest{MsgID: m.newMsgID(), From: from, To: to, Text: req.Text}
	// The mailbox has its own field rules, and an idle execution has no
	// process for To to name.
	if err := dreq.Validate(); err != nil && !toExecution {
		refuseUnaudited(http.StatusBadRequest, ipeers.ValidationCode(err), "outbound request invalid: "+boundRemote(err.Error(), entry.Token))
		return
	}
	msgID := dreq.MsgID
	if m.stopCtx.Err() != nil {
		refuseUnaudited(http.StatusServiceUnavailable, ipeers.ErrNotReady, "daemon is stopping")
		return
	}
	if m.audit == nil {
		refuseUnaudited(http.StatusServiceUnavailable, ipeers.ErrAuditUnavailable, "audit store is not available")
		return
	}
	id, err := m.audit.Insert(store.PeerMessage{
		MsgID:         msgID,
		Direction:     store.DirOut,
		TS:            m.now(),
		FromHostID:    snap.hostID,
		FromSessionID: from.AgentSessionID,
		ToHostID:      targetHostID,
		ToSessionID:   to.AgentSessionID,
		DeclaredMode:  mode,
		Bytes:         len(req.Text),
	})
	if err != nil {
		m.logf("peers: send %s to %q: audit insert: %v", msgID, targetAlias, err)
		writeWireError(w, http.StatusServiceUnavailable, ipeers.APIError{Error: ipeers.ErrAuditUnavailable, Detail: "audit insert failed"})
		return
	}

	if toExecution {
		m.sendExecution(w, r, started, id, dreq, target.ExecutionID, origin.Address, ipeers.SendResponse{
			MsgID: msgID, ToHostID: targetHostID, ToAddress: toAddress, To: to, EffectiveMode: mode,
		})
		return
	}

	// 7b + 8 (local). Steps 7b and 8 for a local target — the pair rate
	// limit, the frame, the socket write, the audit result and the response —
	// are deliverLocal's (send_local.go). It is entered AFTER the insert
	// above, which is the whole reason it takes that row's id: its first act
	// is a refusal that belongs on the audited side of the step-7 boundary.
	//
	// An early return rather than an else: the remote arm below is the rest
	// of this function and is left exactly where it was. There is no strategy
	// object here on purpose — two concrete transports read more plainly than
	// one interface with two implementations.
	if isLocal {
		replyInbox, fromName := req.OriginInbox, origin.Address
		if isSelfNotice(r.Context()) {
			// a notice the daemon speaks in the session's own voice must not offer a way to answer it: a native reply goes to the frame's
			// `from` socket, which here would be the session's own - an unaudited, unlimited loop. The reply route points nowhere (codex)
			replyInbox, fromName = "", systemNoticeName
		} else if m.repliesByMailbox(origin) {
			replyInbox, fromName = "", ipeers.AddressWithRef(origin.Address, origin.Ref)
		}
		m.deliverLocal(w, dreq, id, mode, replyInbox, fromName, target.Agent.Inbox, targetHostID, targetAlias, toAddress)
		return
	}

	// 8. The outbound call, under stopCtx rather than the request context:
	// a caller that leaves mid-call must not turn a delivery the receiver
	// already made into an unrecorded one.
	postCtx, cancelPost := context.WithTimeout(m.stopCtx, ipeers.InterDaemonTimeout)
	defer cancelPost()
	resp, remote, err := m.post(postCtx, m.deliverClient, entry.URL, entry.Token, dreq)
	var uncertain *DeliveryUncertainError
	switch {
	case errors.As(err, &uncertain):
		// The request went out in full and the answer never came: the receiver may have delivered. Answer what the contract
		// promises — delivery_uncertain, 200 — so the caller does not resend; the audit row keeps the cause.
		text := boundRemote(err.Error(), entry.Token)
		m.setResult(id, "", ipeers.ResultDeliveryUncertain, text)
		m.logf("peers: send %s to %q: no answer to the deliver call (it may have been delivered): %s", msgID, targetAlias, text)
		_ = json.NewEncoder(w).Encode(ipeers.SendResponse{
			MsgID:     msgID,
			ToHostID:  targetHostID,
			ToAddress: toAddress,
			To:        to,
			Result:    ipeers.ResultDeliveryUncertain,
			// EffectiveMode stays empty: no receiver answered, so nobody knows whether it lowered bypass to prompting.
		})
		return
	case err != nil:
		text := boundRemote(err.Error(), entry.Token)
		m.setResult(id, "", "", text)
		m.logf("peers: send %s to %q: deliver call failed: %s", msgID, targetAlias, text)
		writeWireError(w, http.StatusBadGateway, ipeers.APIError{
			Error:  ipeers.ErrRemoteError,
			Detail: "the deliver call to the peer failed",
			Remote: &ipeers.RemoteError{Status: 0, Error: text},
		})
		return
	case remote != nil:
		// postDeliver already scrubbed the entry's token; m.post is a seam,
		// so the fields are scrubbed again here rather than trusted.
		remote.Error = boundRemote(remote.Error, entry.Token)
		remote.Detail = boundRemote(remote.Detail, entry.Token)
		m.setResult(id, "", remote.Error, remote.Detail)
		m.logf("peers: send %s to %q refused by peer: %d %s: %s", msgID, targetAlias, remote.Status, remote.Error, remote.Detail)
		writeWireError(w, http.StatusBadGateway, ipeers.APIError{
			Error:  ipeers.ErrRemoteError,
			Detail: "the peer refused the delivery",
			Remote: remote,
		})
		return
	}

	// resp.Result / resp.EffectiveMode are the receiver's text, admitted by
	// postDeliver only as values this daemon itself would produce.
	errText := ""
	if resp.OneWay {
		errText = ipeers.ErrNoReturnRoute
	}
	m.setResult(id, resp.EffectiveMode, resp.Result, errText)
	_ = json.NewEncoder(w).Encode(ipeers.SendResponse{
		MsgID:         msgID,
		ToHostID:      targetHostID,
		ToAddress:     toAddress,
		To:            to,
		Result:        resp.Result,
		EffectiveMode: resp.EffectiveMode,
		OneWay:        resp.OneWay,
	})
}

// DeliveryUncertainError is a /deliver call that failed AFTER the whole request had been written — the client timed out waiting
// for the answer, or the connection dropped before it: the receiver may have delivered, so the caller must not resend and the
// answer is delivery_uncertain, not a failure (#1009, spec §4.4). A call that never got the request out (the connection was
// refused, the dial timed out) is a plain error: nothing reached the receiver.
type DeliveryUncertainError struct{ Err error }

func (e *DeliveryUncertainError) Error() string { return e.Err.Error() }
func (e *DeliveryUncertainError) Unwrap() error { return e.Err }
