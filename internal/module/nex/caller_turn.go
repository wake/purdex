package nex

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
	"lab.protype.tw/wake/nexen/store"
)

func turnLimit(m *Module) time.Duration { return m.delegateTimeout }

var (
	turnCreate = callerWrite{answer: []string{"id", "state", "effective_profile"}, limit: turnLimit} // its body is buildCreate's
	turnSend   = callerWrite{required: []string{"lease_id", "text"}, optional: []string{"client_msg_id"},
		answer: []string{"turn_id", "delivery", "duplicate", "turn_state"}, limit: turnLimit}
)

// prepareTurn makes the engine's request of a caller's, and names the execution if there is one already. It runs with the caller's
// lock held, so what it looks at is not changed by the caller itself. False when it has answered, or the client is gone.
type prepareTurn func(w http.ResponseWriter, r *http.Request, c callerdb.Caller, body []byte) (execID string, out []byte, ok bool)

func (g *callerGateway) prepareCreate(w http.ResponseWriter, _ *http.Request, c callerdb.Caller, body []byte) (string, []byte, bool) {
	out, ref := g.buildCreate(c, body)
	if ref != nil {
		ref.write(w)
	}
	return "", out, ref == nil
}

// prepareSend lets a message through only to an idle execution: the engine would queue any number of them (caller token spec §6.3).
func (g *callerGateway) prepareSend(w http.ResponseWriter, r *http.Request, _ callerdb.Caller, body []byte) (string, []byte, bool) {
	out, ref := turnSend.request(body)
	if ref != nil {
		ref.write(w)
		return "", nil, false
	}
	e, ok := g.owned(w, r, g.slot)
	if ok && e.State != store.StateIdle {
		callerError(w, http.StatusConflict, "execution_busy")
		return "", nil, false
	}
	return e.ID, out, ok
}

// handleTurn is a route that starts a turn, which costs money: one at a time for each caller, and only within its limits.
func (g *callerGateway) handleTurn(cw callerWrite, prepare prepareTurn) http.HandlerFunc {
	return g.requests.limited(func(w http.ResponseWriter, r *http.Request) {
		body, ok := g.bodyOf(w, r)
		if !ok {
			return
		}
		if _, ref := readObject(body); ref != nil { // not worth waiting for the lock
			ref.write(w)
			return
		}
		out, ref := g.runTurn(w, r, cw, prepare, body)
		switch {
		case ref != nil:
			ref.write(w)
		case out != nil:
			httpx.WriteJSON(w, http.StatusOK, out)
		}
	})
}

// runTurn has the engine start a turn, and returns what the caller is told; neither when prepare has answered or the client left
// before anything was begun. The caller's lock is free again by then, so a client that is slow to take the answer does not keep it.
func (g *callerGateway) runTurn(w http.ResponseWriter, r *http.Request, cw callerWrite, prepare prepareTurn, body []byte) (map[string]json.RawMessage, *refusal) {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	action := callerActions[r.Pattern]
	ctx, cancel := context.WithTimeout(r.Context(), g.m.callerEngineLimit())
	unlock, err := g.m.lockCaller(ctx, p.ID)
	cancel()
	if err != nil {
		if r.Context().Err() != nil {
			return nil, nil
		}
		return nil, &refusal{Status: http.StatusServiceUnavailable, Code: "nex_busy"}
	}
	defer unlock()
	c, ref := g.m.validCaller(p.ID, action)
	if ref != nil {
		return nil, ref
	}
	execID, req, ok := prepare(w, r, c, body)
	if !ok {
		return nil, nil
	}
	auditID, ref := g.admitTurn(r, c, action, execID)
	if auditID == 0 {
		return nil, ref
	}
	if a, ok := w.(*callerAnswer); ok {
		a.begun = true
	}
	out, ref := g.ask(r, cw, execID, req)
	status, code := http.StatusOK, ""
	if ref != nil {
		status, code = ref.Status, ref.Code
	} else if state, _ := jsonString(out["state"]); state == string(store.StateRejected) || state == string(store.StateFailed) {
		code = state
	}
	if id, ok := jsonString(out["id"]); ok && execID == "" {
		execID = id
	}
	if err := g.m.callers.Finish(auditID, execID, status, code); err != nil { // the turn stays counted
		g.m.logf("nex: caller %s: auditing the outcome of %s, %d: %v", p.ID, action, status, err) // the store's errors carry no content
	}
	return out, ref
}
