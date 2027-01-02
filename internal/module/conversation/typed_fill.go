package conversation

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/tmux"
)

// typedCtx is what one request decided before it started to send.
type typedCtx struct {
	stageTok uint64 // the stage ledger's token of this request (stages.go claim)
	td       *typedDeps
	id, text string
	expected string
	tmuxID   string
	owner    agentOwner
	expect   string    // reset: the composer text the fill may replace
	reset    bool      // the fill runs on though the App hangs up
	slash    bool      // a slash command: the Enter goes out only while the light is idle
	filledAt time.Time // when the mod's accepted fill landed
}

// fillSubmit is the mod path: the mod fills the composer, then the daemon presses Enter. Locks are held by the caller.
func (m *Module) fillSubmit(w http.ResponseWriter, r *http.Request, c *typedCtx, tune typedTuning) {
	td := c.td
	ctx := r.Context()
	if c.reset {
		// Cancelled with the request, the draft would be replaced and our text then cleared; the queue's own limits still hold.
		ctx = context.WithoutCancel(ctx)
	}
	res, err := td.q.SubmitFill(ctx, c.owner.SessionID, c.id, c.text, c.expect)
	switch {
	case errors.Is(err, promptq.ErrBusy):
		refuse(w, http.StatusTooManyRequests, "busy")
		return
	case err != nil:
		fail(w, http.StatusInternalServerError, "internal")
		return
	}
	switch res.Status {
	case promptq.Accepted:
		c.filledAt = tune.now()
		if res.FilledAt > 0 {
			c.filledAt = time.UnixMilli(res.FilledAt)
		}
		m.stages.setAttempt(c.owner.SessionID, c.id, c.stageTok, stageFilled, "", "fill", c.filledAt)
		// Once the fill is accepted the Enter goes out even if the client disconnected meanwhile: sending beats leaving text
		// behind in the composer (spec §5).
		m.enter(w, c, res, tune)
	case promptq.Dropped:
		// nothing was typed, or the mod cleaned it: no Enter. Text is set only for input_not_empty / input_has_attachment.
		writeTyped(w, http.StatusConflict, typedAnswer{Outcome: "refused", Reason: res.Reason, Error: res.Reason, Input: res.Text, InputTruncated: res.Truncated})
	case promptq.Busy:
		refuse(w, http.StatusTooManyRequests, "busy")
	case promptq.NoMod:
		refuse(w, http.StatusConflict, "no_owner_yet")
	case promptq.Timeout:
		refuse(w, http.StatusConflict, "mod_timeout") // never handed out: nothing typed, safe to send again
	default: // unknown: our text may be in the composer
		if res.Reason == "client_gone" || ctx.Err() != nil {
			m.spawnFinaliser(c, tune)
		} else if res.Reason == "fill_mismatch" {
			// The mod leaves a changed fill where it is (#4561): only a composer holding exactly our text is cleared.
			c.filledAt = tune.now() // no filled_at with this report: without a floor, an earlier message reads a left text
			m.cleanAndRefuse(w, c, res.Reason)
			return
		} else {
			m.cleanup(td, c.id, "") // the answer is unknown whether or not this clears
		}
		writeTyped(w, http.StatusOK, typedAnswer{Outcome: "unknown", Mode: "fill"})
	}
}

// fillFresh: the accepted fill is still recent enough for an Enter (C1).
func fillFresh(res promptq.Result, now time.Time) bool {
	return res.ReceivedAt > 0 && now.Sub(time.UnixMilli(res.ReceivedAt)) <= enterFreshness
}

// enter: the fill is in the composer. C1: only a fresh result, a composer that still reads exactly our text and a light
// that is still not waiting (a slash command: still idle) get an Enter; the `entering` mark is written before the keys go out (the at-most-once line).
func (m *Module) enter(w http.ResponseWriter, c *typedCtx, res promptq.Result, tune typedTuning) {
	td := c.td
	if !fillFresh(res, tune.now()) {
		m.cleanAndRefuse(w, c, "stale")
		return
	}
	// The person may have typed over or sent our text since the fill. Not the request's context: a hang-up must not stop the Enter.
	left := time.UnixMilli(res.ReceivedAt).Add(enterFreshness).Sub(tune.now())
	ctx, cancel := context.WithTimeout(context.Background(), min(enterReadTimeout, left))
	asked := tune.now()
	now, readErr := td.q.Read(ctx, c.owner.SessionID)
	cancel()
	// A late answer can be ready together with the expired context and still come back accepted: the clock decides.
	if tune.now().Sub(asked) > enterReadTimeout || readErr != nil || now.Status != promptq.Accepted || now.Truncated || now.Text != c.text {
		m.cleanAndRefuse(w, c, "stale")
		return
	}
	st, lightOK := m.freshLight(c.owner)
	if !lightOK { // fail closed: a dialog may have appeared during the fill
		m.cleanAndRefuse(w, c, "light_unavailable")
		return
	}
	if st == "waiting" {
		m.cleanAndRefuse(w, c, "waiting")
		return
	}
	if c.slash && st != "idle" {
		m.cleanAndRefuse(w, c, "command_needs_idle")
		return
	}
	if !fillFresh(res, tune.now()) { // the read took its share
		m.cleanAndRefuse(w, c, "stale")
		return
	}
	if err := td.q.MarkEntering(c.id); err != nil {
		m.cleanAndRefuse(w, c, "conflict") // the row is not ours to enter, but our text may still be in the composer
		return
	}
	m.stages.noteEnter(c.owner.SessionID, c.id, c.stageTok, tune.now())
	err := td.keys.SendKeysIfInstanceAndMode(c.tmuxID, c.expected, c.owner.TmuxPaneID, tmux.KeyEnter)
	if err == nil {
		_ = td.q.MarkEntered(c.id)
		writeTyped(w, http.StatusOK, typedAnswer{Outcome: "handed", Mode: "fill"})
		return
	}
	if reason, ok := guardReason(err); ok {
		// tmux declined: nothing was sent, so the row steps back and the composer is cleaned
		m.stages.noteEnter(c.owner.SessionID, c.id, c.stageTok, time.Time{})
		_ = td.q.MarkEnterRefused(c.id)
		m.cleanAndRefuse(w, c, reason)
		return
	}
	// tmux could not be completed: the Enter may or may not have gone. The row is unknown; our text is cleared best effort
	// (safe: clear_if only clears the composer when it still holds exactly our text, so a sent message is untouched).
	_ = td.q.MarkUnknown(c.id)
	cleared := false
	for i := 0; i < 2 && !cleared; i++ { // one retry; a clear_if that is dropped (not_ours) or unanswered did not clear
		ctx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
		res, err := td.q.ClearIf(ctx, c.owner.SessionID, c.text)
		cancel()
		cleared = err == nil && res.Status == promptq.Accepted
	}
	if !cleared {
		// The row is unknown with its Enter marked, so MarkGaveUp (never-entering rows only) does not apply; the ledger sweep
		// settles such a row at once, so it does not count as open. The text itself may be stuck: say so.
		log.Printf("typed submit %s: clean-up after an unknown Enter failed twice; the text may be stuck in the composer", c.id)
	}
	writeTyped(w, http.StatusOK, typedAnswer{Outcome: "unknown", Mode: "fill"})
}

// cleanup clears our text out of the composer (best effort, one retry) and always lets the row reach an end state: when both
// tries fail the row is settled as cleanup_gave_up, so it stops counting toward the open typed rows. reason is why the
// message was not sent ("" when the caller does not answer with one). false: our text may still be in the composer. Clean
// means the mod cleared it, or the row already says cleared; any other not_clearable row (evicted by the sweep while tmux
// hung, say) leaves nothing to ask with but proves nothing about the composer. Callers hold the locks.
func (m *Module) cleanup(td *typedDeps, id, reason string) bool {
	for i := 0; i < 2; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
		res, err := td.q.ClearFilled(ctx, id, reason)
		cancel()
		if err == nil && res.Status == promptq.Accepted {
			return true
		}
		if err == nil && res.Reason == "not_clearable" {
			row, ok := td.q.Lookup(id)
			return ok && row.Phase == promptq.PhaseCleared && row.Reason != "cleanup_gave_up"
		}
	}
	_ = td.q.MarkGaveUp(id)
	return false
}

// cleanAndRefuse refuses with reason once our text is out of the composer; when it may still be there, that is the answer.
func (m *Module) cleanAndRefuse(w http.ResponseWriter, c *typedCtx, reason string) {
	if !m.cleanup(c.td, c.id, reason) {
		m.stages.noteLeft(c.owner.SessionID, c.id, c.stageTok, c.filledAt) // before the answer makes the stage unknown
		leftInComposer(w)
		return
	}
	refuse(w, http.StatusConflict, reason)
}
