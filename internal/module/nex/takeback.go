package nex

// POST /api/sessions/{code}/nex-takeback (spec §4.4 "Daemon: nex-takeback"):
// the reverse of handoff.go — settle the execution, resume its Claude Code
// session in the tmux pane, and archive the execution. Shares the
// per-session lock, the error shape and waitForCC with the handoff.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/tmux"
)

// takebackRequest is the body of POST /api/sessions/{code}/nex-takeback.
// ResumeCommand is the host's cc resume template with the session id left
// as `{id}`; LeaseID is the control lease the caller already holds on the
// execution, if any — with one, the daemon interrupts under it and never
// releases it.
type takebackRequest struct {
	ExpectedTmuxInstance string `json:"expected_tmux_instance"`
	ExecutionID          string `json:"execution_id"`
	ResumeCommand        string `json:"resume_command"`
	LeaseID              string `json:"lease_id,omitempty"`
}

// settled reports whether an execution state is one a take-back may resume
// from: the transcript has no writer, so the terminal can become one.
// Rejected counts (conversation entity D6): a start failure never wrote.
func settled(s store.State) bool {
	return s == store.StateIdle || s == store.StateFailed || s == store.StateTerminated || s == store.StateRejected
}

// boundToSession reports whether exec is the execution a handoff of
// session code on this host created: its handoff_session label names the
// code and its origin is handoffOrigin(hostID, code). Labels are the
// canonical JSON text the store keeps; a value that does not decode to an
// object is not bound (never "bound by default").
func boundToSession(exec store.Execution, hostID, code string) bool {
	var labels map[string]string
	if err := json.Unmarshal([]byte(exec.Labels), &labels); err != nil {
		return false
	}
	return labels[handoffSessionLabel] == code && exec.Origin == handoffOrigin(hostID, code)
}

// handleNexTakeback resumes an execution's Claude Code session in its tmux
// pane, then exits the worker (terminate + archive) under the control held
// for the whole transfer (conversation entity D2/D5). Every check that needs no execution
// access runs first — session, generation, "is CC already back?" — so a
// stale tab cannot interrupt a running execution it can no longer resume
// (spec §4.4 step 1). Control is then taken for a running or idle row, the
// row is re-read under that control, settled, renewed, resumed, and only
// then is the worker exited.
func (m *Module) handleNexTakeback(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")

	if m.sys.service == nil || m.sys.store == nil || m.opts.Config == nil {
		msg := "nex engine unavailable"
		if m.initErr != nil {
			msg = m.initErr.Error()
		}
		writeHandoffError(w, http.StatusServiceUnavailable, "nex_unavailable", msg, nil)
		return
	}

	var body takebackRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeHandoffError(w, http.StatusBadRequest, "malformed_body", "invalid request body: "+err.Error(), nil)
		return
	}
	if !tmux.ValidInstance(body.ExpectedTmuxInstance) {
		writeHandoffError(w, http.StatusBadRequest, "invalid_instance", "invalid expected_tmux_instance", nil)
		return
	}
	if body.ExecutionID == "" {
		writeHandoffError(w, http.StatusBadRequest, "missing_execution_id", "execution_id is required", nil)
		return
	}
	if body.ResumeCommand == "" {
		writeHandoffError(w, http.StatusBadRequest, "missing_resume_command", "resume_command is required", nil)
		return
	}
	principal, err := m.principal(r)
	if err != nil {
		writeHandoffError(w, http.StatusInternalServerError, "principal_unresolved", err.Error(), nil)
		return
	}

	if !m.locks.TryLock(code) {
		writeHandoffError(w, http.StatusConflict, "handoff_in_progress", "a handoff is already in progress for this session", nil)
		return
	}
	defer m.locks.Unlock(code)

	// Preflight: nothing below touches the execution.
	sess, err := session.GetSessionWithin(r.Context(), m.sessions, code)
	if err != nil {
		writeHandoffError(w, http.StatusInternalServerError, "session_lookup_failed", err.Error(), nil)
		return
	}
	if sess == nil {
		writeHandoffError(w, http.StatusNotFound, "session_missing", "session not found", nil)
		return
	}
	expected := body.ExpectedTmuxInstance
	if m.sessions.TmuxInstance() != expected {
		writeHandoffError(w, http.StatusConflict, "tmux_instance_mismatch", "session belongs to another tmux generation", nil)
		return
	}
	target := paneTarget(sess)
	if m.prober.IsAliveFor("cc", target) {
		writeHandoffError(w, http.StatusConflict, "cc_already_running", "Claude Code is already running in the pane", nil)
		return
	}

	// Every engine call below runs under detachedContext(r.Context(), …),
	// as Delegate does in the handoff: from the first engine call on, a
	// client that disconnects must not cancel the sequence halfway — an
	// interrupted execution whose pane never received its resume, or an
	// acquired lease whose release was cancelled, is worse than finishing
	// for a caller who is no longer listening. Each call has its own
	// budget, so an engine that never answers ends in a 500 and the lock
	// is released; release and archive get fresh contexts of their own so
	// an expired interrupt budget cannot take them down with it.
	parent := r.Context()
	execID := body.ExecutionID

	exec, err := m.getExecution(parent, execID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeHandoffError(w, http.StatusNotFound, "execution_not_found", "execution not found", nil)
			return
		}
		writeHandoffError(w, http.StatusInternalServerError, "store_error", "reading execution: "+err.Error(), nil)
		return
	}

	// Step 1b: the execution must be the one a handoff of THIS session
	// created — label and origin both, as the handoff wrote them. Another
	// session's execution, one launched from the Headless section, or a row
	// from another host is refused before any lease, interrupt, send or
	// archive: the caller cannot resume it in this pane, so stopping it
	// would only strand it.
	if !boundToSession(exec, m.opts.Config.HostID, code) {
		writeHandoffError(w, http.StatusConflict, "execution_not_bound", "execution is not bound to this session",
			map[string]any{"execution_id": execID, "session_code": code})
		return
	}

	// Step 1c: the conversation id. Without one there is nothing to resume
	// and nothing to lock; refused before any lock or lease.
	sid := firstNonEmpty(exec.SessionID, exec.ResumeSessionID)
	if sid == "" {
		writeHandoffError(w, http.StatusConflict, "no_session_id", "execution has no Claude Code session id to resume", nil)
		return
	}

	// A second-check abort asks for one Q1 re-check of S once every lock is
	// released (manual_resume.go): the terminal that appeared mid-transfer had
	// its SessionStart skipped while we held sid:<S>. Registered before the
	// execution and sid locks so (LIFO) it runs after both unlock.
	recheckSid := ""
	defer func() {
		if recheckSid != "" {
			m.recheckSession(recheckSid)
		}
	}()

	// Step 1d: the execution lock (codex F1). Take-to-terminal names an
	// execution by path and holds only this key; the session lock above
	// does not exclude it. Both handlers settle → resume → exit the same
	// row, so without this a bound execution could be interrupted and
	// resumed twice — into this pane and into a fresh session — at once.
	// Order is fixed: session lock, execution lock, then sid:<S> (the other
	// handler takes the latter two in the same order), so they cannot
	// deadlock.
	execLock := takeToTerminalLockKey(execID)
	if !m.locks.TryLock(execLock) {
		writeHandoffError(w, http.StatusConflict, "takeback_in_progress", "a take-back is already in progress for this execution",
			map[string]any{"execution_id": execID})
		return
	}
	defer m.locks.Unlock(execLock)

	// Step 1e (D2): the conversation's lock; the manual-resume handler skips
	// S while it is held.
	sidKey := sidLockKey(sid)
	if !m.locks.TryLock(sidKey) {
		writeHandoffError(w, http.StatusConflict, "transfer_in_progress", "this conversation is being moved already",
			map[string]any{"session_id": sid})
		return
	}
	defer m.locks.Unlock(sidKey)

	// Step 1f: an execution that is no longer live (archived or terminated)
	// is not taken back — the SPA never offers it — and the owner check
	// treats only a live row as S's owner.
	if !isLiveExecution(exec) {
		writeHandoffError(w, http.StatusConflict, "execution_archived", "execution is no longer live",
			map[string]any{"execution_id": execID, "session_id": sid})
		return
	}
	if herr := m.checkOwners(parent, sid, exec.ID, ""); herr != nil {
		herr.write(w)
		return
	}

	// From here the worker is live, so every failure leaves it live:
	// exited:false in the detail (the worker's state when the call ends).
	fail := func(herr *handoffError) {
		if herr.detail == nil {
			herr.detail = map[string]any{}
		}
		herr.detail["exited"] = false
		herr.write(w)
	}

	// Control for the whole transfer (D5), for a row that takes sends
	// (running or idle): the caller's lease, else one acquired here, else a
	// pdx holder's preempted (D22: released as the holder, an exclusive one
	// of ours acquired). Held until after the exit; a caller-provided lease
	// is not ours to release (noRelease), an acquired or preempted one is.
	ctl := control{release: noRelease}
	if exec.State == store.StateRunning || exec.State == store.StateIdle {
		var herr *handoffError
		if ctl, herr = m.takeControlMode(parent, execID, body.LeaseID, principal, preemptPdx); herr != nil {
			fail(herr)
			return
		}
		defer func() { ctl.release() }() // the CURRENT ctl: renewControlMode below may replace it
		// The row read above predates the control: a turn may have started
		// since, and the lease fences only sends made from now on. Settle
		// what the row says under control.
		fresh, gerr := m.getExecution(parent, execID)
		if gerr != nil {
			fail(&handoffError{http.StatusInternalServerError, "store_error", "re-reading execution: " + gerr.Error(), nil})
			return
		}
		exec = fresh
		if !isLiveExecution(exec) {
			(&handoffError{http.StatusConflict, "execution_archived", "execution is no longer live",
				map[string]any{"execution_id": execID, "session_id": sid, "exited": true}}).write(w)
			return
		}
	}
	exec, sid, herr := m.settleForResume(parent, exec, ctl)
	if herr != nil {
		fail(herr)
		return
	}
	if ctl.LeaseID != "" {
		// A full TTL from here: the fence must outlive the resume, even when
		// the caller's lease had seconds left. A lease lost since is re-taken
		// (preempting again), so the exit runs under a live one.
		if ctl, herr = m.renewControlMode(parent, execID, ctl, principal, preemptPdx); herr != nil {
			fail(herr)
			return
		}
	}

	// Last look before a key goes out, lock still held: the store read and
	// the interrupt above are a window in which the user can resume by
	// hand, and a resume command typed into a pane that already runs CC
	// lands in CC's prompt as text. The execution is left as it is (settled,
	// unarchived); the SPA learns which session is already up.
	if m.prober.IsAliveFor("cc", target) {
		fail(&handoffError{http.StatusConflict, "cc_already_running", "Claude Code is already running in the pane",
			map[string]any{"session_id": sid}})
		return
	}

	// And the owners once more: the re-check narrows, but cannot close, the
	// window against an external resume; manual resumes are reconciled by
	// the Q1 handler (P1a-4). Nothing was created here, so nothing to kill.
	if herr := m.checkOwners(parent, sid, exec.ID, ""); herr != nil {
		recheckSid = sid
		fail(herr)
		return
	}

	if herr := m.resumeInWindow(sess, expected, applySessionFlags(body.ResumeCommand, m.readingOf(sid, exec.Labels)), sid); herr != nil {
		fail(herr)
		return
	}

	// Mark S and wait for the terminal's frame before the exit (PR #1586 C2).
	m.afterResume(parent, "takeback", sid)

	// The terminal is now the writer of that transcript: the worker exits
	// under the transfer's control (terminate + archive). The resume
	// succeeded, so the answer is 200 either way; a worker that could not
	// exit is reported as exited:false with exit_error.
	out, herr := m.exitWorker(parent, exec, ctlPtr(ctl), principal)
	resp := map[string]any{"session_id": sid, "archived": out.Archived, "exited": out.Exited()}
	if herr != nil {
		m.logf("nex: takeback %s: exiting %s after the resume: %s (%s)", code, execID, herr.code, herr.msg)
		resp["exit_error"] = herr.code
	}
	m.logf("nex: takeback %s ← execution %s (session %s, exited=%v)", code, execID, sid, out.Exited())
	// The terminal owns S once the resume succeeded, whether or not the worker could exit (the answer is 200 either way).
	m.broadcastBackend(sid, "terminal", execID, code, "takeback")
	writeJSON(w, http.StatusOK, resp)
}

// handoffError is a step's structured failure — status, code, message and
// the extra fields the step contributes — for the handler to write with
// the shape writeHandoffError has always produced.
type handoffError struct {
	status int
	code   string
	msg    string
	detail map[string]any
}

func (e *handoffError) write(w http.ResponseWriter) {
	writeHandoffError(w, e.status, e.code, e.msg, e.detail)
}

// settleForResume brings an already-read execution to a state a terminal
// may resume from (exec-to-terminal spec §4.4): a running one is
// interrupted under ctl and re-read; the result must be settled and carry
// a session id (SessionID, else ResumeSessionID). Shared by the
// session-bound take-back and take-to-terminal, which each run their own
// preflights before calling it.
//
// Lease contract (conversation entity D5): the caller takes control
// (takeControlMode — held_by / lease_error are its answers) and holds it for
// the whole transfer; this helper only acts under ctl, and never acquires
// or releases a lease, on any path. On error, sid is empty.
func (m *Module) settleForResume(parent context.Context, exec store.Execution, ctl control) (store.Execution, string, *handoffError) {
	if exec.State == store.StateRunning {
		_, err := m.interruptExecution(parent, execution.InterruptRequest{ExecutionID: exec.ID, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID})
		switch {
		case err == nil, errors.Is(err, execution.ErrNoLiveTurn):
			// Idle by the time the signal went out: nothing to stop.
		case errors.Is(err, execution.ErrInterruptUnconfirmed):
			return exec, "", &handoffError{http.StatusGatewayTimeout, "interrupt_unconfirmed", "interrupt not confirmed: " + err.Error(), nil}
		default:
			return exec, "", &handoffError{http.StatusInternalServerError, "interrupt_failed", "interrupting execution: " + err.Error(), nil}
		}
		fresh, err := m.getExecution(parent, exec.ID)
		if err != nil {
			return exec, "", &handoffError{http.StatusInternalServerError, "store_error", "re-reading execution: " + err.Error(), nil}
		}
		exec = fresh
	}
	if !settled(exec.State) {
		return exec, "", &handoffError{http.StatusConflict, "execution_not_settled", "execution is " + string(exec.State) + ", not settled",
			map[string]any{"state": string(exec.State)}}
	}
	sid := firstNonEmpty(exec.SessionID, exec.ResumeSessionID)
	if sid == "" {
		return exec, "", &handoffError{http.StatusConflict, "no_session_id", "execution has no Claude Code session id to resume", nil}
	}
	return exec, sid, nil
}

// resumeInWindow types the rendered resume command into the session's
// window 0 — by session id, guarded by the generation the caller expects —
// and waits for Claude Code to come up there (waitForCC). The three
// failures are the take-back's: send_failed, tmux_instance_mismatch (the
// server moved between the caller's sample and the send; nothing was
// delivered), cc_start_timeout (keys went out, CC never appeared). Each
// carries the session id so the caller can offer a manual resume.
func (m *Module) resumeInWindow(sess *session.SessionInfo, expected, resumeCommand, sid string) *handoffError {
	keys := strings.ReplaceAll(resumeCommand, "{id}", sid) + "\n"
	sent, err := m.tmux.SendKeysIfInstanceTarget(sess.TmuxID, paneWindow, expected, keys)
	if err != nil {
		return &handoffError{http.StatusInternalServerError, "send_failed", "sending resume command: " + err.Error(),
			map[string]any{"session_id": sid}}
	}
	if !sent {
		return &handoffError{http.StatusConflict, "tmux_instance_mismatch", "tmux server restarted before the resume command was sent",
			map[string]any{"session_id": sid}}
	}
	if !m.waitForCC(paneTarget(sess)) {
		return &handoffError{http.StatusGatewayTimeout, "cc_start_timeout", "Claude Code did not start in the pane",
			map[string]any{"session_id": sid}}
	}
	return nil
}

// The engine calls of the take-back, each under its own detached, bounded
// context (see handleNexTakeback and detachedContext). The three lease-
// phase calls also run inside a preemptBudget (control.go) when exit's
// preempt phase makes them; noBudget leaves their own timeouts as they are.

func (m *Module) getExecution(parent context.Context, id string) (store.Execution, error) {
	return m.getExecutionWithin(parent, noBudget, id)
}

func (m *Module) getExecutionWithin(parent context.Context, b preemptBudget, id string) (row store.Execution, err error) {
	err = b.run(parent, m.engineOpTimeout, func(ctx context.Context) error {
		row, err = m.sys.store.Get(ctx, id)
		return err
	})
	return row, err
}

func (m *Module) acquireLease(parent context.Context, execID, principal string) (store.Lease, error) {
	return m.acquireLeaseWithin(parent, noBudget, execID, principal)
}

func (m *Module) acquireLeaseWithin(parent context.Context, b preemptBudget, execID, principal string) (lease store.Lease, err error) {
	err = b.run(parent, m.engineOpTimeout, func(ctx context.Context) error {
		lease, err = m.sys.service.AcquireLease(ctx, execID, principal)
		return err
	})
	return lease, err
}

func (m *Module) releaseLease(parent context.Context, execID, leaseID, principal string) error {
	return m.releaseLeaseWithin(parent, noBudget, execID, leaseID, principal)
}

func (m *Module) releaseLeaseWithin(parent context.Context, b preemptBudget, execID, leaseID, principal string) error {
	return b.run(parent, m.leaseCleanupTimeout, func(ctx context.Context) error {
		return m.sys.service.ReleaseLease(ctx, execID, leaseID, principal)
	})
}

func (m *Module) interruptExecution(parent context.Context, req execution.InterruptRequest) (execution.InterruptResult, error) {
	ctx, cancel := detachedContext(parent, m.engineInterruptTimeout)
	defer cancel()
	return m.sys.service.Interrupt(ctx, req)
}

func (m *Module) archiveExecution(parent context.Context, req execution.ArchiveRequest) error {
	ctx, cancel := detachedContext(parent, m.engineOpTimeout)
	defer cancel()
	return m.sys.service.Archive(ctx, req)
}

func (m *Module) terminateExecution(parent context.Context, req execution.TerminateRequest) error {
	ctx, cancel := detachedContext(parent, m.engineTerminateTimeout)
	defer cancel()
	return m.sys.service.Terminate(ctx, req)
}
