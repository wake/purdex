package conversation

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/slashcmds"
	"github.com/wake/purdex/internal/tmux"
)

// POST /api/sessions/{code}/submit (K-1a-2, spec docs/specs/2026-10-11-keystroke-submit-spec.md §3): put the message into
// Claude Code's composer and press Enter, so Claude Code's own queue owns it. With the Purdex mod: the mod fills the composer
// (promptq fill), the daemon checks it is still fresh and presses Enter through the generation / pane-mode guard. Without a
// mod, after 10 s of no owner: blind typing, marked mode "keys". /submit-reset also leaves copy mode, may replace the composer
// text the App showed, and never types blind. The route says which, never the body: an older daemon answers 404 / 403.
//
// Order: validate the body, answer a known id from the ledgers (a replay is correct even if the session vanished), resolve
// the session and owner, take the pane lock then the session lock, re-resolve everything under the locks, then send.
//
// A slash command is typed only when the terminal's list allows it (asked before the locks), into the same run in the same
// directory, while it is idle, and only through the mod.

type sessionSubmitRequest struct {
	Text                 string `json:"text"`
	ClientMsgID          string `json:"client_msg_id"`
	ExpectedTmuxInstance string `json:"expected_tmux_instance"`
	// Optional: the conversation the caller means, wherever it runs in the tmux session; gone is owner_changed, nothing typed.
	ExpectedSessionID string `json:"expected_session_id"`
	// ExpectedInput (reset only): the composer text the App showed; the composer is replaced only if it holds exactly this.
	ExpectedInput string `json:"expected_input"`
}

// maxTypedBody takes both texts at 16 KB with every byte escaped in JSON (6 bytes each).
const maxTypedBody = 2*6*promptq.MaxTextBytes + 4<<10

// agentOwner is the resolved pane owner (an alias keeps the typed files short).
type agentOwner = agent.PaneOwner

func (m *Module) handleSessionSubmit(w http.ResponseWriter, r *http.Request) {
	m.sessionSubmit(w, r, false)
}

func (m *Module) handleSessionSubmitReset(w http.ResponseWriter, r *http.Request) {
	m.sessionSubmit(w, r, true)
}

// sessionSubmit serves both routes; they share the ledgers, so an id sent through either is typed once.
func (m *Module) sessionSubmit(w http.ResponseWriter, r *http.Request, reset bool) {
	td := m.typedDeps()
	if td == nil {
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	var in sessionSubmitRequest
	if status, code := decodeBodyMax(w, r, &in, maxTypedBody); code != "" {
		fail(w, status, code)
		return
	}
	switch {
	case !clientMsgIDRe.MatchString(in.ClientMsgID):
		fail(w, http.StatusBadRequest, "bad_client_msg_id")
		return
	case !tmux.ValidInstance(in.ExpectedTmuxInstance):
		fail(w, http.StatusBadRequest, "bad_expected_tmux_instance")
		return
	case in.ExpectedSessionID != "" && !sessionIDRe.MatchString(in.ExpectedSessionID), reset && in.ExpectedSessionID == "":
		fail(w, http.StatusBadRequest, "bad_expected_session_id")
		return
	case in.ExpectedInput != "" && (!reset || len(in.ExpectedInput) > promptq.MaxTextBytes):
		fail(w, http.StatusBadRequest, "bad_reset")
		return
	}
	text, code := cleanPrompt(in.Text)
	if code == "" && (text[0] == '!' || slashcmds.PersonOnly(text)) {
		code = "needs_terminal"
	}
	if code != "" {
		fail(w, http.StatusBadRequest, code)
		return
	}
	name, slash := slashcmds.Name(text)
	if slash {
		text = text[strings.IndexByte(text, '/'):] // only white space and joiners come before it
	}
	text = padTrailingBackslash(text)
	if len(text) > maxPromptBytes { // the padding can push an exactly-at-limit text over: the limit applies to what goes out
		fail(w, http.StatusBadRequest, "too_long")
		return
	}
	tune := m.tuning()
	if m.answerKnown(w, td, in.ClientMsgID, tune) { // replay first: before the session or the owner are looked at
		return
	}
	scode := r.PathValue("code")
	info, err := td.sessions.GetSession(scode)
	switch {
	case err != nil:
		fail(w, http.StatusInternalServerError, "internal")
		return
	case info == nil:
		fail(w, http.StatusNotFound, "session_not_found")
		return
	case info.TmuxInstance != in.ExpectedTmuxInstance:
		refuse(w, http.StatusConflict, "generation")
		return
	}
	owner, ok := m.resolveClaudeOwner(w, r, td, scode, in.ExpectedSessionID)
	if !ok {
		return
	}
	if slash && !m.terminalAllows(r.Context(), owner.Cwd, name) { // before the locks: asking can take seconds
		if !m.answerKnown(w, td, in.ClientMsgID, tune) { // another request of the id may have sent it meanwhile
			fail(w, http.StatusBadRequest, "needs_terminal")
		}
		return
	}
	// From here the message is followed (stage received); the handler's answer decides its last stage. A replay answered under
	// the locks (a concurrent request recorded the id meanwhile) writes nothing.
	tok := m.stages.begin(owner.SessionID, in.ClientMsgID, text, tune.now())
	sw := &stageWriter{ResponseWriter: w}
	w = sw
	replayed := false
	defer func() {
		if !replayed {
			m.recordAnswer(owner.SessionID, in.ClientMsgID, tok, sw, tune.now())
		}
	}()
	release, ok := m.lockPaneAndSession(r.Context(), owner.TmuxPaneID, owner.SessionID, tune.lockWait)
	if !ok {
		refuse(w, http.StatusTooManyRequests, "busy")
		return
	}
	defer release()

	// Under the locks: the ledgers again (a concurrent request may have recorded the id), the owner again (it may have moved
	// while we waited) and the pane's identity.
	if m.answerKnown(w, td, in.ClientMsgID, tune) {
		replayed = true
		return
	}
	again, ok := m.resolveClaudeOwner(w, r, td, scode, in.ExpectedSessionID)
	if !ok {
		return
	}
	if again.SessionID != owner.SessionID || again.TmuxPaneID != owner.TmuxPaneID {
		refuse(w, http.StatusConflict, "owner_changed")
		return
	}
	// This request is the one that sends: it owns the id's stages from here (an earlier request of the same id that gave up
	// waiting for the locks, or is still waiting, can no longer overwrite them).
	tok = m.stages.claim(owner.SessionID, in.ClientMsgID, text, tune.now())
	confirmed, ok := m.paneIsUnique(w, r, td, again)
	if !ok {
		return
	}
	if slash && !(sameRun(owner, again) && sameRun(owner, confirmed)) { // the list that allowed the command was that run's
		refuse(w, http.StatusConflict, "owner_changed")
		return
	}
	light := m.lightOf(again)
	if light == "waiting" {
		refuse(w, http.StatusConflict, "waiting")
		return
	}
	// Only the mod can see the composer: keys mode would append to an unseen draft, and turn a command into a message.
	if (reset || slash) && !td.q.HasOwner(again.SessionID) {
		refuse(w, http.StatusConflict, "no_owner_yet")
		return
	}
	if reset && promptq.HasAttachment(in.ExpectedInput) {
		refuse(w, http.StatusConflict, "input_has_attachment")
		return
	}
	// A scrolled pane would swallow the Enter: say so before anything is typed, not after (the Enter's own guard stays).
	readyCtx, cancelReady := context.WithTimeout(r.Context(), tune.readyFor) // the locks are held: a hung tmux must not keep them
	ready := func() error {
		return td.keys.CheckPaneReady(readyCtx, info.TmuxID, in.ExpectedTmuxInstance, again.TmuxPaneID)
	}
	err = ready()
	if reset && errors.Is(err, tmux.ErrPaneBusy) { // leave copy / view mode; another mode stays and is still busy
		if !td.q.HasOwner(again.SessionID) { // the mod left meanwhile: the scroll position cannot be given back
			cancelReady()
			refuse(w, http.StatusConflict, "no_owner_yet")
			return
		}
		if err = td.keys.CancelPaneMode(readyCtx, info.TmuxID, in.ExpectedTmuxInstance, again.TmuxPaneID); err == nil {
			err = ready()
		}
	}
	cancelReady()
	if err != nil {
		reason, ok := guardReason(err)
		if !ok {
			reason = "tmux_unavailable" // it could not be checked: nothing was typed, and nothing is let through
		}
		refuse(w, http.StatusConflict, reason)
		return
	}
	// What a command does in a running turn was not measured. Last before the fill (a reset replaces the draft), and read
	// fresh: the owner lookup's light may be old.
	if slash {
		if st, _ := m.freshLight(again); st != "idle" {
			refuse(w, http.StatusConflict, "command_needs_idle")
			return
		}
	}
	c := &typedCtx{stageTok: tok, td: td, id: in.ClientMsgID, text: text, expected: in.ExpectedTmuxInstance, tmuxID: info.TmuxID, owner: again, expect: in.ExpectedInput, reset: reset, slash: slash}
	if reset || slash || td.q.HasOwner(again.SessionID) {
		m.fillSubmit(w, r, c, tune)
		return
	}
	m.keysSubmit(w, c, light, tune)
}

// lightOf is the frame's current light: the cheap read when there is one, else what the owner lookup saw.
func (m *Module) lightOf(o agent.PaneOwner) string {
	if m.light != nil {
		if st, ok := m.light.LightStatus(o.SessionID, o.FrameID); ok {
			return st
		}
	}
	return o.Status
}

// freshLight is the light read right before a key goes out. ok is false when the cheap source exists but cannot answer (or
// answers unknown): the caller fails closed and types nothing. Without a cheap source the owner lookup's status is all there is.
func (m *Module) freshLight(o agent.PaneOwner) (string, bool) {
	if m.light == nil {
		return o.Status, o.Status != "" && o.Status != "unknown"
	}
	st, ok := m.light.LightStatus(o.SessionID, o.FrameID)
	if !ok || st == "" || st == "unknown" {
		return "", false
	}
	return st, true
}
