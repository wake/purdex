package teammod

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/wake/purdex/internal/team"
)

// 分流 routes (spec §6.6 steps 1–7; wire: internal/team/wire_ask.go).
//
//	POST /api/ask/begin        the mod opens a hook row for the native dialog it is showing
//	GET  /api/ask/wait/{id}    the mod's bounded long-poll (renews the lease, like /api/team/approvals/{id})
//	POST /api/ask/report/{id}  the native dialog settled: answered_local (terminal first) or dismissed
//
// A remote client answers through the ordinary decide route (handleDecide →
// decideHook). Every close goes through closeAs, so a hook row competes in
// the same CAS as a lead request and broadcasts exactly one closed — plus
// the one deliberate second closed of a terminal_override.

// terminalClient is decided_by for a close the terminal made.
func terminalClient() *team.Client {
	return &team.Client{Kind: team.ClientKindTerminal, Label: team.ClientKindTerminal}
}

// hookPayloadFor validates the begin payload for kind and returns it
// normalised with tool_use_id and terminal_only set by the daemon. An error
// string names what is wrong (a 400).
func hookPayloadFor(kind team.Kind, toolUseID string, raw json.RawMessage, terminalOnly bool) ([]byte, string) {
	switch kind {
	case team.KindHookAsk:
		var p team.HookAskPayload
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, "payload is not a hook_ask payload: " + err.Error()
			}
		}
		var qs []json.RawMessage
		if err := json.Unmarshal(p.Questions, &qs); err != nil || len(qs) == 0 {
			return nil, "payload.questions must be a non-empty array"
		}
		p.ToolUseID, p.TerminalOnly = toolUseID, terminalOnly
		b, err := json.Marshal(p)
		if err != nil {
			return nil, "encode payload: " + err.Error()
		}
		return b, ""
	case team.KindHookPermission:
		var p team.HookPermissionPayload
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, "payload is not a hook_permission payload: " + err.Error()
			}
		}
		if strings.TrimSpace(p.ToolName) == "" {
			return nil, "payload.tool_name is required"
		}
		if len(p.ToolInput) == 0 {
			p.ToolInput = json.RawMessage(`{}`)
		}
		p.ToolUseID, p.TerminalOnly = toolUseID, terminalOnly
		b, err := json.Marshal(p)
		if err != nil {
			return nil, "encode payload: " + err.Error()
		}
		return b, ""
	default:
		return nil, "kind must be hook_ask or hook_permission"
	}
}

// newHookRow is a fresh open hook row for origin, not yet stored, and its
// request hash. A terminal_only row has no lease (nobody polls it); a
// mod-raised one has a HookLeaseS lease, renewed by each /api/ask/wait.
// Neither has a deadline (NoExpiryAt): the row lives as long as the native
// dialog.
func (m *Module) newHookRow(origin team.Origin, kind team.Kind, payload []byte, terminalOnly bool) (team.Approval, string) {
	now := m.now()
	lease := now + team.HookLeaseS*1000
	if terminalOnly {
		lease = team.NoExpiryAt
	}
	a := team.Approval{
		ID: uuid.NewString(), Kind: kind, HostID: m.hostID(), Origin: origin, Payload: payload, State: team.StateOpen,
		CreatedAt: now, DeadlineAt: team.NoExpiryAt, LeaseUntil: lease,
	}
	return a, requestHash(kind, origin.SessionID, 0, payload)
}

// openHookRow inserts and announces a hook row for origin. Callers hold
// createMu.
func (m *Module) openHookRow(origin team.Origin, kind team.Kind, payload []byte, terminalOnly bool) (team.Approval, error) {
	a, hash := m.newHookRow(origin, kind, payload, terminalOnly)
	stored, _, inserted, err := m.store.Create(a, hash)
	if err != nil {
		return team.Approval{}, err
	}
	if !inserted {
		return team.Approval{}, errors.New("fresh uuid already present")
	}
	m.announceOpened(stored, terminalOnly)
	return stored, nil
}

// takeOverTerminalOnly replaces the open terminal_only row old with a fresh
// answerable row for the mod's begin. The close and the insert are one
// transaction (Store.ReplaceTerminalOnly): an error leaves old open and
// announces nothing. Only after the commit come old's closed and wake-up
// (when this call closed it — something else may have first) and then the
// new row's opened, so a card sees the read-only card go before the
// answerable one arrives. Callers hold createMu.
func (m *Module) takeOverTerminalOnly(old team.Approval, origin team.Origin, kind team.Kind, payload []byte) (team.Approval, error) {
	a, hash := m.newHookRow(origin, kind, payload, false)
	closed, won, stored, err := m.store.ReplaceTerminalOnly(old.ID, Close{State: team.StateDismissed, DecidedAt: m.now()}, a, hash)
	if err != nil {
		return team.Approval{}, err
	}
	if won {
		m.logf("[team] approval %s dismissed: the mod's begin takes it over as %s", old.ID, stored.ID)
		m.announceClosed(closed, nil)
	}
	m.announceOpened(stored, false)
	return stored, nil
}

func (m *Module) announceOpened(a team.Approval, terminalOnly bool) {
	m.logf("[team] approval %s opened: kind=%s origin=%s (%s) terminal_only=%v", a.ID, a.Kind, a.Origin.Ref, a.Origin.SessionID, terminalOnly)
	m.broadcast("opened", &a)
}

// handleAskBegin is POST /api/ask/begin (spec §6.6 step 1).
func (m *Module) handleAskBegin(w http.ResponseWriter, r *http.Request) {
	if m.stopping() {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping", nil)
		return
	}
	var req team.AskBeginRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.SessionID) == "" || strings.TrimSpace(req.ToolUseID) == "" {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "session_id and tool_use_id are required", nil)
		return
	}
	payload, bad := hookPayloadFor(req.Kind, req.ToolUseID, req.Payload, false)
	if bad != "" {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, bad, nil)
		return
	}
	// No remote responder ⇒ no row at all: the native dialog runs alone and
	// the mod pays nothing more (step 1). Checked before the origin lookup,
	// which reads the registry. A question already answered remotely comes
	// first: its answer is still owed when the client has gone again.
	if !m.anyResponder() {
		if m.handBackAnswered(w, req, payload) { // only reads: no createMu
			return
		}
		m.writeErr(w, http.StatusConflict, team.ErrNoResponders, "no client is connected to this host", nil)
		return
	}
	origin, ok, err := m.origins.ResolveOriginBySession(req.SessionID)
	if err != nil {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "registry unavailable; retry", nil)
		return
	}
	if !ok {
		m.writeErr(w, http.StatusNotFound, team.ErrUnknownSession, "session_id is not a live Claude Code session on this host", nil)
		return
	}
	m.createMu.Lock()
	defer m.createMu.Unlock()
	if m.stopping() {
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "daemon is stopping", nil)
		return
	}
	open, found, err := m.store.OpenByToolUse(origin.SessionID, req.ToolUseID)
	if err != nil {
		m.logf("[team] ask begin: %v", err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if found && !isTerminalOnly(open) {
		m.writeErr(w, http.StatusConflict, team.ErrAskOpen, "this tool use already has an open request", &open)
		return
	}
	// After the open lookup, not before: a decide (which does not take createMu) between the two leaves a row found here.
	if m.handBackAnswered(w, req, payload) {
		return
	}
	if m.afterOpenByToolUse != nil {
		m.afterOpenByToolUse()
	}
	var stored team.Approval
	if found {
		// The settings hook got here first (the mod's hello was missed):
		// the read-only card gives way to an answerable one, atomically.
		stored, err = m.takeOverTerminalOnly(open, origin, req.Kind, payload)
	} else {
		stored, err = m.openHookRow(origin, req.Kind, payload, false)
	}
	if err != nil {
		m.logf("[team] ask begin: %v", err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	m.writeJSON(w, http.StatusCreated, team.AskBeginResponse{ID: stored.ID})
}

// handBackAnswered answers a hook_ask begin with the id of the question's newest mod-opened row when that row holds a
// remote answer (#4634: the reply to the first begin was lost, or the mod did not get to wait on it): the mod waits on it
// and gets the answer, and the person is not asked twice. terminal_override and every other close are not answers to hand
// out, nor is an answer to other questions than payload's. True when it wrote the response (200, or the storage error).
func (m *Module) handBackAnswered(w http.ResponseWriter, req team.AskBeginRequest, payload []byte) bool {
	if req.Kind != team.KindHookAsk {
		return false
	}
	a, ok, err := m.store.LatestHookByToolUse(req.SessionID, req.ToolUseID, 0)
	if err != nil {
		m.logf("[team] ask begin: %v", err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return true
	}
	if !ok || a.Kind != team.KindHookAsk || (a.State != team.StateApproved && a.State != team.StateDenied) || !sameQuestions(a.Payload, payload) {
		return false
	}
	m.writeJSON(w, http.StatusOK, team.AskBeginResponse{ID: a.ID})
	return true
}

// sameQuestions is whether two hook_ask payloads ask the same questions, compared as decoded values.
func sameQuestions(a, b []byte) bool {
	var x, y struct {
		Questions any `json:"questions"`
	}
	return json.Unmarshal(a, &x) == nil && json.Unmarshal(b, &y) == nil && reflect.DeepEqual(x, y)
}

// isTerminalOnly reads the payload flag both hook payloads carry.
func isTerminalOnly(a team.Approval) bool {
	var p struct {
		TerminalOnly bool `json:"terminal_only"`
	}
	return json.Unmarshal(a.Payload, &p) == nil && p.TerminalOnly
}

// pollRow is the long-poll of GET /api/team/approvals/{id} and of
// GET /api/ask/wait/{id}: register the waiter, renew the lease, read, and
// while open and wait > 0 wait for the close, the timer, the client or Stop,
// then read again. ok=false means an error response was written.
func (m *Module) pollRow(w http.ResponseWriter, r *http.Request, id string) (team.Approval, bool) {
	wait, err := pollWait(r.URL.Query().Get("wait"))
	if err != nil {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, err.Error(), nil)
		return team.Approval{}, false
	}
	ch := m.addWaiter(id)
	defer m.removeWaiter(id, ch)
	if err := m.store.RenewPollLease(id, m.now()); err != nil {
		m.logf("[team] get %s: %v", id, err)
		m.writeErr(w, http.StatusServiceUnavailable, team.ErrNotReady, "storage error; retry", nil)
		return team.Approval{}, false
	}
	a, ok, err := m.store.Get(id)
	if err != nil {
		m.logf("[team] get %s: %v", id, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return team.Approval{}, false
	}
	if !ok {
		m.writeErr(w, http.StatusNotFound, team.ErrNotFound, "no such approval request", nil)
		return team.Approval{}, false
	}
	if m.afterRead != nil {
		m.afterRead(id)
	}
	if a.State == team.StateOpen && wait > 0 {
		timer := time.NewTimer(time.Duration(wait) * time.Second)
		defer timer.Stop()
		select {
		case <-ch:
		case <-timer.C:
		case <-r.Context().Done():
		case <-m.stopCtx.Done():
		}
		if a, ok, err = m.store.Get(id); err != nil || !ok {
			m.logf("[team] get %s after wait: ok=%v err=%v", id, ok, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
			return team.Approval{}, false
		}
	}
	return a, true
}

// askWaitOf maps a hook row to the wait body (spec §6.6 step 2). A remote
// answer is answered_remote with its hook: approved for either kind, and
// denied for both — a hook_permission (hook.behavior "deny") and a hook_ask
// (hook.message, the person's reply instead of answers; decideHook only
// closes a hook_ask denied with one).
func askWaitOf(a team.Approval) team.AskWaitResponse {
	switch {
	case a.State == team.StateOpen:
		return team.AskWaitResponse{State: team.AskStillOpen}
	case a.State == team.StateApproved,
		a.State == team.StateDenied && (a.Kind == team.KindHookPermission || a.Kind == team.KindHookAsk):
		return team.AskWaitResponse{State: team.AskAnsweredRemote, Hook: a.Hook}
	default:
		return team.AskWaitResponse{State: team.AskClosed, Reason: string(a.State)}
	}
}

// handleAskWait is GET /api/ask/wait/{id}?wait=25.
func (m *Module) handleAskWait(w http.ResponseWriter, r *http.Request) {
	a, ok := m.pollRow(w, r, r.PathValue("id"))
	if !ok {
		return
	}
	if !team.IsHookKind(a.Kind) {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "not a hook request", nil)
		return
	}
	m.writeJSON(w, http.StatusOK, askWaitOf(a))
}

// handleAskReport is POST /api/ask/report/{id} (spec §6.6 steps 3, 5, 6).
// answered_local closes an open row through the CAS; when a remote decide
// already won (approved or denied), the terminal's answer still stands: the
// row becomes terminal_override and a second closed is broadcast. The
// terminal's answer is required and checked by kind first (localHookFor):
// without it the report is 400 and touches nothing. dismissed closes an
// open row (any hook it carries is ignored); against a closed one it is a
// no-op. Both answer the row as it now is, so a repeat is idempotent.
func (m *Module) handleAskReport(w http.ResponseWriter, r *http.Request) {
	var req team.AskReportRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	m.reportHookRow(w, r.PathValue("id"), req)
}

// handleAskReportByToolUse is POST /api/ask/report (#1848): the same report, for a mod that never learned the row's id because
// `pdx ask begin` had not answered when the person answered in the terminal. The row is the newest hook row of the session's tool
// use created at or after `since` (the time the mod took before it called begin, so an earlier row of the same tool use is never
// the one reported); none yet is 404 not_found, which the CLI retries until begin's row lands. The session is not looked up in
// the registry: it may be over by now. Same auth as every /api/ask route (the daemon-wide token middleware).
func (m *Module) handleAskReportByToolUse(w http.ResponseWriter, r *http.Request) {
	var req team.AskReportRequest
	if !m.decodeBody(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.SessionID) == "" || strings.TrimSpace(req.ToolUseID) == "" || req.Since <= 0 {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "session_id, tool_use_id and since are required", nil)
		return
	}
	if req.State != team.StateAnsweredLocal && req.State != team.StateDismissed { // before the lookup: a bad state is never retried
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, `state must be "answered_local" or "dismissed"`, nil)
		return
	}
	a, ok, err := m.store.LatestHookByToolUse(req.SessionID, req.ToolUseID, req.Since)
	if err != nil {
		m.logf("[team] ask report by tool use %s/%s: %v", req.SessionID, req.ToolUseID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if !ok {
		m.writeErr(w, http.StatusNotFound, team.ErrNotFound, "no hook request for that tool use yet", nil)
		return
	}
	m.reportHookRow(w, a.ID, req)
}

// reportHookRow is the report of spec §6.6 steps 3, 5, 6 on row id (by id or by tool use).
func (m *Module) reportHookRow(w http.ResponseWriter, id string, req team.AskReportRequest) {
	if req.State != team.StateAnsweredLocal && req.State != team.StateDismissed {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, `state must be "answered_local" or "dismissed"`, nil)
		return
	}
	a, ok, err := m.store.Get(id)
	if err != nil {
		m.logf("[team] ask report %s: %v", id, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if !ok {
		m.writeErr(w, http.StatusNotFound, team.ErrNotFound, "no such approval request", nil)
		return
	}
	if !team.IsHookKind(a.Kind) {
		m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "not a hook request", nil)
		return
	}
	now := m.now()
	c := Close{State: req.State, DecidedAt: now}
	if req.State == team.StateAnsweredLocal {
		// Validated before any CAS: a hookless answer must neither close an
		// open row nor override a remote answer (P8a-1b review).
		hook, bad := localHookFor(a.Kind, req.Hook)
		if bad != "" {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, bad, nil)
			return
		}
		c.DecidedBy = terminalClient()
		c.Hook = hook
	}
	after, won, err := m.closeAs(id, c)
	if err != nil {
		m.logf("[team] ask report %s: %v", id, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if won {
		m.logf("[team] approval %s %s by the terminal (origin %s)", id, after.State, after.Origin.Ref)
		m.writeJSON(w, http.StatusOK, after)
		return
	}
	if req.State == team.StateAnsweredLocal && (after.State == team.StateApproved || after.State == team.StateDenied) {
		// Step 5: the remote decide won the CAS — an approve, or a
		// hook_permission deny — but the terminal had already shown its
		// answer. Record the override and tell every card.
		over, won, err := m.store.OverrideIfDecided(id, now, c.Hook)
		if err != nil {
			m.logf("[team] ask report %s: %v", id, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
			return
		}
		if won {
			m.logf("[team] approval %s terminal_override: the terminal's answer replaces %q's (origin %s)", id, labelOf(after.DecidedBy), after.Origin.Ref)
			m.broadcast("closed", &over)
		}
		m.writeJSON(w, http.StatusOK, over)
		return
	}
	m.writeJSON(w, http.StatusOK, after)
}

// localHookFor checks the terminal's answer of an answered_local report for
// kind and returns it in the kind's shape (as decideHook shapes a remote
// one): non-empty answers for a hook_ask; behavior allow (with
// updated_input) or deny (with message) for a hook_permission. A non-empty
// string names what is wrong (a 400).
func localHookFor(kind team.Kind, h *team.HookDecision) (*team.HookDecision, string) {
	if h == nil {
		h = &team.HookDecision{}
	}
	switch kind {
	case team.KindHookAsk:
		if len(h.Answers) == 0 {
			return nil, "answered_local of a hook_ask needs hook.answers"
		}
		return &team.HookDecision{Answers: h.Answers}, ""
	case team.KindHookPermission:
		switch h.Behavior {
		case "allow":
			return &team.HookDecision{Behavior: "allow", UpdatedInput: h.UpdatedInput}, ""
		case "deny":
			return &team.HookDecision{Behavior: "deny", Message: h.Message}, ""
		}
		return nil, `answered_local of a hook_permission needs hook.behavior "allow" or "deny"`
	default:
		return nil, "not a hook request"
	}
}

func labelOf(c *team.Client) string {
	if c == nil {
		return ""
	}
	return c.Label
}

// chatReplyMax is the longest reply (in runes, after trimming) a phone can
// send back instead of picking answers.
const chatReplyMax = 4000

// chatReply validates the person's reply to a hook_ask: trimmed, 1..chatReplyMax
// runes, valid UTF-8. Per rune only \n and \t may be control characters; refused
// are every other control character (\r, NUL, ESC), Unicode bidi controls
// (U+061C, U+200E/F, U+202A-E, U+2066-9), U+2028/U+2029 and every other format
// character (Cf, e.g. U+200B, U+FEFF) except ZWNJ/ZWJ (U+200C/D, emoji
// sequences) and the tag characters U+E0020-E007F (flag sequences). Variation
// selectors are Mn and stay legal. This blocks display spoofing in terminals.
func chatReply(raw string) (string, bool) {
	msg := strings.TrimSpace(raw)
	if msg == "" || !utf8.ValidString(msg) || utf8.RuneCountInString(msg) > chatReplyMax {
		return "", false
	}
	for _, r := range msg {
		if r == '\n' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) || r == 0x2028 || r == 0x2029 {
			return "", false
		}
		if unicode.Is(unicode.Cf, r) && r != 0x200C && r != 0x200D && (r < 0xE0020 || r > 0xE007F) {
			return "", false
		}
	}
	return msg, true
}

// decideHook is handleDecide's branch for a hook row (spec §6.6 steps 4–5):
// the remote client's answer rides in `hook`; a terminal_only card is
// read-only; hook_ask takes approve with answers, or deny with the person's
// reply in hook.message (never both), hook_permission takes approve (allow)
// or deny. The close goes through the same closeAs.
func (m *Module) decideHook(w http.ResponseWriter, a team.Approval, req team.DecideRequest, state team.State, client team.Client) {
	if isTerminalOnly(a) {
		m.writeErr(w, http.StatusConflict, team.ErrTerminalOnly, "這題只能在終端機回答", &a)
		return
	}
	hook := req.Hook
	if hook == nil {
		hook = &team.HookDecision{}
	}
	switch a.Kind {
	case team.KindHookAsk:
		if state == team.StateDenied {
			msg, ok := chatReply(hook.Message)
			if !ok || hook.Answers != nil {
				m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "a denied hook_ask needs hook.message (1-4000 runes; no control, bidi or invisible format characters except \\n, \\t, ZWJ/ZWNJ and emoji tags) and no hook.answers", nil)
				return
			}
			hook = &team.HookDecision{Message: msg}
			break
		}
		if state != team.StateApproved {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "a hook_ask is answered with decision approve and hook.answers, or deny and hook.message", nil)
			return
		}
		if len(hook.Answers) == 0 {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, "hook.answers is required", nil)
			return
		}
		// The mod takes a remote answer only if it answers exactly the questions asked (its answersFit); say so now rather than
		// approving what the terminal will not take (#1845).
		var p team.HookAskPayload
		if err := json.Unmarshal(a.Payload, &p); err != nil {
			m.logf("[team] decide %s: unreadable hook_ask payload: %v", a.ID, err)
			m.writeErr(w, http.StatusInternalServerError, errStorage, "the stored request is unreadable; see the daemon log", nil)
			return
		}
		if fit, why := answersFit(p.Questions, hook.Answers); !fit {
			m.writeErr(w, http.StatusBadRequest, team.ErrBadRequest, why, nil)
			return
		}
		hook = &team.HookDecision{Answers: hook.Answers}
	case team.KindHookPermission:
		if state == team.StateApproved {
			hook = &team.HookDecision{Behavior: "allow", UpdatedInput: hook.UpdatedInput}
		} else {
			hook = &team.HookDecision{Behavior: "deny", Message: hook.Message}
		}
	}
	after, won, err := m.closeAs(a.ID, Close{State: state, DecidedAt: m.now(), DecidedBy: &client, Hook: hook})
	if err != nil {
		m.logf("[team] decide %s: %v", a.ID, err)
		m.writeErr(w, http.StatusInternalServerError, errStorage, "team.db failed; see the daemon log", nil)
		return
	}
	if !won {
		m.writeErr(w, http.StatusConflict, team.ErrAlreadyDecided, "this request was closed first by someone else", &after)
		return
	}
	m.logf("[team] approval %s %s by %s %q from %s (origin %s)", a.ID, after.State, client.Kind, client.Label, client.Addr, after.Origin.Ref)
	m.writeJSON(w, http.StatusOK, after)
}
