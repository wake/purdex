// internal/module/team/commands_handler.go
package teammod

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/wake/purdex/internal/config"
	peersmod "github.com/wake/purdex/internal/module/peers"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
)

// CommandsRoute is the cross-host team commands route (spec §6.2): a lead host's daemon POSTs one TeamCommand.
const CommandsRoute = "/api/peers/team/commands"

// maxCommandBody is the body cap of a command (§3.1 rule 8).
const maxCommandBody = 64 << 10

// maxCommandField bounds every string a command carries.
const maxCommandField = 256

var uuidV4 = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func (m *Module) writeCommandErr(w http.ResponseWriter, status int, code, detail string) {
	m.writeJSON(w, status, team.CommandRefusal{Error: code, Detail: detail})
}

// handleTeamCommand serves POST /api/peers/team/commands. The order is the contract (spec §6.1, as /deliver):
// the binding of the host principal to its live entry, the per-host rate limit and the body cap BEFORE the body
// is decoded, then shape, to_host_id and kind; then the store decides in one transaction (idempotency by id and
// content, consent, the row change, the owed notice, the log entry).
//
// This version applies adopt, release, end and lead_moved. Any other kind is 400 unsupported_kind, never stored.
// The inventory announces no kind yet (X3d), so no lead host sends these.
func (m *Module) handleTeamCommand(w http.ResponseWriter, r *http.Request) {
	var entry config.PeerHost
	var ourHostID string
	principal, _, berr := peersmod.BindHostPrincipal(r, "team commands", func(alias string) (config.PeerHost, bool) {
		var ok bool
		entry, ourHostID, ok = m.peerEntry(alias)
		return entry, ok
	})
	if berr != nil {
		m.logf("[team] command refused (%s): %s", berr.Code, berr.Detail)
		m.writeCommandErr(w, berr.Status, berr.Code, berr.Detail)
		return
	}
	// After the binding (§6.1): an identity refusal is permanent and must not read as a retryable 503.
	if m.stopCtx.Err() != nil {
		m.writeCommandErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping")
		return
	}

	// The JSON value is kept as received (surrounding whitespace is not content): the store hashes those bytes — a replay
	// is the same value bytes, a field of a newer version makes another command — and decodes them itself.
	var raw json.RawMessage
	switch st := peersmod.AdmitDecode(w, r, m.cmdLimit, entry.HostID, maxCommandBody, &raw); st {
	case 0:
	case http.StatusTooManyRequests:
		m.writeCommandErr(w, st, ipeers.ErrRateLimited, "host rate limit exceeded")
		return
	case http.StatusRequestEntityTooLarge:
		m.writeCommandErr(w, st, team.ErrCommandBadRequest, "body over 64 KiB")
		return
	default:
		m.writeCommandErr(w, st, team.ErrCommandBadRequest, "invalid JSON body")
		return
	}
	var cmd team.TeamCommand
	if err := json.Unmarshal(raw, &cmd); err != nil {
		m.writeCommandErr(w, http.StatusBadRequest, team.ErrCommandBadRequest, "the body is not a command")
		return
	}
	if !uuidV4.MatchString(cmd.ID) || cmd.Kind == "" || cmd.TeamID == "" {
		m.writeCommandErr(w, http.StatusBadRequest, team.ErrCommandBadRequest, "id (a UUID v4), kind and team_id are required")
		return
	}
	if cmd.ToHostID != ourHostID {
		m.writeCommandErr(w, http.StatusConflict, team.ErrCommandWrongHost, "this command is addressed to another host")
		return
	}
	switch cmd.Kind {
	case team.CommandAdopt, team.CommandRelease, team.CommandKill, team.CommandRelay, team.CommandSpawn, team.CommandEnd, team.CommandLeadMoved, team.CommandVoid, team.CommandAppearance:
	default:
		m.writeCommandErr(w, http.StatusBadRequest, team.ErrCommandUnsupportedKind, "this host does not apply "+boundText(cmd.Kind)+" commands")
		return
	}
	if msg := validateCommand(cmd); msg != "" {
		m.writeCommandErr(w, http.StatusBadRequest, team.ErrCommandBadRequest, msg)
		return
	}

	plan := CommandPlan{LeadHostID: entry.HostID, Body: raw, Consent: entry.AllowTeam, Now: m.now(), HostID: ourHostID}
	if cmd.Kind == team.CommandSpawn && (m.tmux == nil || m.sessions == nil) {
		m.writeCommandErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "spawn is not available on this daemon")
		return
	}
	if cmd.Kind == team.CommandAdopt && entry.AllowTeam {
		o, found, err := m.origins.ResolveOriginBySession(cmd.TargetSessionID)
		if err != nil {
			m.logf("[team] command %s: resolve target: %v", cmd.ID, err)
			m.writeCommandErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "registry unavailable; retry")
			return
		}
		if found && o.Ref == cmd.TargetRef {
			plan.Target = &o
			// from the session's virtual address now (Origin.Name is the registry's raw name, which a rename leaves behind): no store
			// to time out, and a ref-form address (no name) gives "", so "" means no persona code
			plan.TargetCode = addressCode(o.Address)
		}
	}
	if cmd.Kind == team.CommandKill && plan.Consent {
		if status, code, detail := m.prepareKill(&plan, cmd); status != 0 {
			m.writeCommandErr(w, status, code, detail)
			return
		}
	}
	// The work above took time (a registry read): the binding and the consent are the entry's as of now, not as of
	// the bind — for EVERY kind, an admin may have turned AllowTeam off or re-created the alias for another host
	// meanwhile. The remaining window is the store call itself.
	if m.afterTargetResolved != nil {
		m.afterTargetResolved()
	}
	fresh, _, ok := m.peerEntry(principal.Alias)
	if !ok || fresh.HostID != entry.HostID {
		m.writeCommandErr(w, http.StatusForbidden, ipeers.ErrHostUnverified, "host entry no longer matches the authenticated host")
		return
	}
	// Consent can be revoked since the bind, never promoted: the target was resolved only for a host that had it.
	plan.Consent = plan.Consent && fresh.AllowTeam
	if cmd.Kind == team.CommandSpawn && plan.Consent {
		plan.SpawnCwd, _ = resolveUnderRoots(fresh.TeamRoots, cmd.Cwd)
	}
	// A spawn's name is reserved here before the transaction (it holds team.db's write lock, and the name service may read it): the
	// lead host's choice, exactly. A name held here, or not a persona code, leaves the spawn without one and it goes on.
	// reserve → apply → conditional release is one section per daemon (spawnNameMu): a reservation is the op's, not a request's, so two
	// copies of one command that overlap must not interleave (the failed one's release would take the name of the one that commits)
	reservedName, nameLocked := false, false
	if cmd.Kind == team.CommandSpawn && plan.Consent && plan.SpawnCwd != "" && cmd.PoolName != "" {
		m.spawnNameMu.Lock()
		nameLocked = true
		defer func() {
			if nameLocked {
				m.spawnNameMu.Unlock()
			}
		}()
		plan.PoolName = m.reserveExactName(cmd.PoolName, cmd.ID, plan.Now)
		reservedName = plan.PoolName != ""
	}
	plan.HandoffDir = m.relayDir
	plan.ModOK = func(sessionID string) bool { return m.modProtocolAtLeast(sessionID, team.MinMemberRelayModVersion) }
	var res CommandResult
	var err error
	if cmd.Kind == team.CommandRelay || cmd.Kind == team.CommandVoid {
		// a relay and the void of one are decided against the op's state, which the relay machinery moves under createMu (D9)
		m.createMu.Lock()
		res, err = m.store.ApplyTeamCommand(plan)
		m.createMu.Unlock()
	} else {
		res, err = m.store.ApplyTeamCommand(plan)
	}
	if reservedName && (err != nil || res.Status != http.StatusOK || res.Replayed) {
		m.releaseUnlessOpen(cmd.ID) // refused, expired, failed, or a replay: only an op that is open keeps its name
	}
	if nameLocked {
		m.spawnNameMu.Unlock()
		nameLocked = false
	}
	switch {
	case errors.Is(err, ErrCommandIDConflict):
		m.writeCommandErr(w, http.StatusConflict, team.ErrCommandIDConflict, "the id is already used by a different command")
		return
	case err != nil:
		m.logf("[team] command %s %s: %v", cmd.Kind, cmd.ID, err)
		m.writeCommandErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log")
		return
	}
	if res.Status != http.StatusOK {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(res.Status)
		_, _ = w.Write(res.Body)
		return
	}
	if cmd.Kind == team.CommandRelay {
		m.sendRemoteRelayControlAsync(entry.HostID, cmd.MK, cmd.OpID) // a replay too: it sends only while the op is still requested
	}
	if cmd.Kind == team.CommandSpawn && !res.Replayed {
		m.startRemoteSpawn(cmd.ID)
	}
	if cmd.Kind == team.CommandEnd {
		if err := m.killEndedSpawnSessions(entry.HostID, cmd.TeamID); err != nil {
			m.logf("[team] end %s: %v", cmd.ID, err)
			m.writeCommandErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "could not stop the team's unregistered spawns; retry")
			return
		}
	}
	if cmd.Kind == team.CommandVoid {
		if err := m.killVoidedSpawnSession(entry.HostID, cmd.CommandID); err != nil {
			m.logf("[team] void %s: %v", cmd.ID, err)
			m.writeCommandErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "could not stop the voided spawn's session; retry")
			return
		}
	}
	if cmd.Kind == team.CommandKill && plan.Consent {
		// Decided and logged (or replayed): now the signal, which a failure here leaves to the lead host's retry of this
		// very command (a replay signals again). The consent is read once more right before it (the window left is the
		// signal call itself, as for every write of this route); a consent withdrawn since leaves the decision standing
		// and sends nothing.
		if m.beforeKillSignal != nil {
			m.beforeKillSignal()
		}
		allowed := func() bool {
			again, _, ok := m.peerEntry(principal.Alias)
			return ok && again.HostID == entry.HostID && again.AllowTeam
		}
		if !allowed() {
			m.kickRemoteNotices()
			m.writeJSON(w, http.StatusOK, team.TeamCommandAnswer{ID: cmd.ID, HostID: ourHostID, Outcome: res.Body})
			return
		}
		status, code, detail := m.signalKill(cmd.MK)
		if status == 0 {
			status, code, detail = m.closeSpawnedSession(cmd.MK, allowed)
		}
		if status != 0 {
			m.writeCommandErr(w, status, code, detail)
			return
		}
	}
	m.kickRemoteNotices() // the command's notice (if it owed one) is committed: tell the member now
	m.writeJSON(w, http.StatusOK, team.TeamCommandAnswer{ID: cmd.ID, HostID: ourHostID, Outcome: res.Body})
}

// peerEntry is the live config entry for alias, and this host's own id, under one read of the config.
func (m *Module) peerEntry(alias string) (e config.PeerHost, ourHostID string, ok bool) {
	m.core.CfgMu.RLock()
	defer m.core.CfgMu.RUnlock()
	ourHostID = m.core.Cfg.HostID
	if i := m.core.Cfg.Peers.FindPeerHostByAlias(alias); i >= 0 {
		return m.core.Cfg.Peers.Hosts[i], ourHostID, true
	}
	return config.PeerHost{}, ourHostID, false
}

// validateCommand checks the fields each kind needs and that every string is bounded and free of control
// characters (they end up in rows and, through templates, in notices). "" means valid.
func validateCommand(c team.TeamCommand) string {
	for _, s := range []string{c.ID, c.Kind, c.ToHostID, c.TeamID, c.TeamName, c.MK, c.Lead.SessionID, c.Lead.Ref, c.Lead.Title,
		c.Lead.Address, c.Lead.ProcStart, c.TargetSessionID, c.TargetRef, c.LeadSessionID, c.LeadRef, c.CommandID, c.OpID, c.Cwd, c.Title, c.Model, c.Effort, c.TeamLabel, c.PoolName} {
		if len(s) > maxCommandField || !utf8.ValidString(s) || strings.IndexFunc(s, unicode.IsControl) >= 0 {
			return "a field is over 256 bytes, not UTF-8, or holds a control character"
		}
	}
	if c.Kind == team.CommandAdopt || c.Kind == team.CommandSpawn {
		// the look a join command may carry (#2346) is optional; when present it is in the form the lead host stores
		if l, err := team.NormaliseTeamLabel(c.TeamLabel); err != nil || l != c.TeamLabel {
			return c.Kind + ": team_label is not a normalised team label"
		}
		if c.TeamColor != nil && (*c.TeamColor < 0 || *c.TeamColor > team.MaxTeamColor) {
			return c.Kind + ": team_color is 0-" + strconv.Itoa(team.MaxTeamColor) + " or absent"
		}
	}
	switch c.Kind {
	case team.CommandAdopt:
		switch {
		case c.MK != c.ID:
			return "adopt: mk is the command id"
		case c.TargetSessionID == "" || c.TargetRef == "":
			return "adopt: target_session_id and target_ref are required"
		case !completeLead(c.Lead):
			return "adopt: the lead's origin tuple (session_id, ref, address, pid, proc_start) is required"
		}
	case team.CommandSpawn:
		return validSpawnCommand(c)
	case team.CommandRelease, team.CommandKill:
		if c.MK == "" {
			return c.Kind + ": mk is required"
		}
	case team.CommandRelay:
		if c.MK == "" || !uuidV4.MatchString(c.OpID) {
			return "relay: mk and op_id (a UUID v4) are required"
		}
	case team.CommandVoid:
		if !uuidV4.MatchString(c.CommandID) || c.CommandID == c.ID {
			return "void: command_id (a UUID v4 other than the void's own id) is required"
		}
	case team.CommandAppearance:
		// the lead host stores what the product rules allow; a value that is not exactly the normalised form is not one
		if n, err := team.NormaliseTeamName(c.TeamName); err != nil || n != c.TeamName {
			return "team.appearance: team_name is not a normalised team name"
		}
		if l, err := team.NormaliseTeamLabel(c.TeamLabel); err != nil || l != c.TeamLabel {
			return "team.appearance: team_label is not a normalised team label"
		}
		if c.TeamColor != nil && (*c.TeamColor < 0 || *c.TeamColor > team.MaxTeamColor) {
			return "team.appearance: team_color is 0-" + strconv.Itoa(team.MaxTeamColor) + " or absent"
		}
	case team.CommandLeadMoved:
		switch {
		case !completeLead(c.Lead):
			return "lead_moved: the lead's origin tuple (session_id, ref, address, pid, proc_start) is required"
		case c.LeadSessionID != c.Lead.SessionID || c.LeadRef != c.Lead.Ref:
			return "lead_moved: lead_session_id and lead_ref must be the lead tuple's own"
		}
	}
	return ""
}

// completeLead: the whole origin tuple the member host needs to present the lead as a reply-capable sender. A
// partial or split tuple never describes one process.
func completeLead(l team.TeamLead) bool {
	return l.SessionID != "" && l.Ref != "" && l.Address != "" && l.ProcStart != "" && l.PID > 0
}

// boundText is s cut to 64 bytes on a rune boundary, for an error detail echoing the sender's text.
func boundText(s string) string {
	if len(s) <= 64 {
		return s
	}
	cut := 64
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

// newCommandLimiter is the per-lead-host admission limiter of the commands route (the /deliver rate).
func newCommandLimiter() *peersmod.HostLimiter {
	return peersmod.NewHostLimiter(ipeers.HostRateLimit, ipeers.HostRateWindow, time.Now)
}
