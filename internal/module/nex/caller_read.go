package nex

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"lab.protype.tw/wake/nexen/store"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
)

// What a caller reads (caller token spec §7). Everything the engine answers is held back until it is cut down to the lists here, so
// a field or an event a later Nexen adds is not given out until someone adds it.

const callerLabel = "pdx.caller"

// callerRowFields is what a caller sees of an execution. Not here: the account, the host's paths, the pid, the error text of a
// refusal, and the names of other clients.
var callerRowFields = []string{
	"id", "state", "provider", "cwd", "brief", "labels", "requested_profile", "effective_profile", "terminal_reason", "last_turn_reason",
	"created_at", "updated_at", "duration_ms", "event_count", "turn_count", "live_turn_id", "archived", "cost_usd", "last_tool",
	"running_tasks", "activity", "session_title", // and "lease", by callerLease
}

// callerEventKinds is the events a caller sees, as the engine wrote them. Spec §7.5 says why each other one is not here.
var callerEventKinds = []string{
	"assistant", "user", "result", "tool_use", "tool_result", "stream_event", "stream_snapshot",
	"execution.terminal", "execution.interrupted", "execution.turn_stalled", "execution.state_changed", "execution.title_changed",
}

var (
	ulidPattern       = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`)
	engineCodePattern = regexp.MustCompile(`^[a-z_]{1,64}$`)
)

// callerError is the gateway's only way to refuse: a code, and never a text of the engine's.
func callerError(w http.ResponseWriter, status int, code string) {
	if a, ok := w.(*callerAnswer); ok {
		a.code = code
	}
	writeNexError(w, status, code, code)
}

// owned finds the execution the path names, if it is the caller's. Only principal_id counts, which nobody can set in a request; a
// label can be forged. Another's execution gets the same answer as one that does not exist.
func (g *callerGateway) owned(w http.ResponseWriter, r *http.Request) (store.Execution, bool) {
	id, err := r.PathValue("id"), error(store.ErrNotFound)
	var e store.Execution
	if ulidPattern.MatchString(id) && !g.inSlot(w, r, func() { e, err = g.m.sys.store.Get(r.Context(), id) }) {
		return store.Execution{}, false
	}
	switch {
	case err == nil && e.PrincipalID == g.self(r):
		if a, ok := w.(*callerAnswer); ok {
			a.execID = e.ID
		}
		return e, true
	case err == nil || errors.Is(err, store.ErrNotFound):
		callerError(w, http.StatusNotFound, "execution_not_found")
	default:
		g.log(r, "reading the execution failed")
		callerError(w, http.StatusServiceUnavailable, "nex_unavailable")
	}
	return store.Execution{}, false
}

// log says who asked for what and how it went, and no text of an error: that can hold a path or an account (spec §10).
func (g *callerGateway) log(r *http.Request, result string) {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	g.m.logf("nex: caller %s: %s: %s", p.ID, r.Pattern, result)
}

// self is the caller's name to Nexen.
func (g *callerGateway) self(r *http.Request) string {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	return callerPrincipal(g.m.opts.Config.HostID, p.ID)
}

// read asks the engine and returns the object it answered. Otherwise it has answered, with no more of a failure than its code. The
// request is a new one: nothing of the caller's gets to the engine but what was checked.
func (g *callerGateway) read(w http.ResponseWriter, r *http.Request, path string, q url.Values) (map[string]json.RawMessage, bool) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, RoutePrefix+path+"?"+q.Encode(), nil)
	if err != nil {
		callerError(w, http.StatusBadRequest, "bad_query")
		return nil, false
	}
	panicked, res := false, newBufferedResponse(listBodyLimit)
	engine := http.StripPrefix(RoutePrefix, recoverer(func(string, ...any) {
		panicked = true
		g.log(r, "the engine panicked")
	}, g.m.sys.handler))
	if !g.inSlot(w, r, func() { engine.ServeHTTP(res, req) }) {
		return nil, false
	}
	switch {
	case panicked:
		callerError(w, http.StatusInternalServerError, "engine_error")
	case res.overflow:
		callerError(w, http.StatusBadGateway, "response_too_large")
	case res.code()/100 != 2:
		callerRefusal(w, res)
	default:
		if obj, err := decodeObject(res.body.Bytes()); err == nil {
			return obj, true
		}
		callerError(w, http.StatusBadGateway, "engine_error")
	}
	return nil, false
}

// callerRefusal passes on that the engine refused, with its code and not its text.
func callerRefusal(w http.ResponseWriter, res *bufferedResponse) {
	code := errorCode(res.body.Bytes())
	if !engineCodePattern.MatchString(code) {
		code = "engine_error"
	}
	callerError(w, res.code(), code)
}

// inSlot runs fn when no other read does, for all callers together: the engine's database has one connection, a list counts every
// event there is, and a page is held in memory. False when it was not run, and that is answered. Nothing is sent to a client while
// the slot is held, so a slow one does not keep it.
func (g *callerGateway) inSlot(w http.ResponseWriter, r *http.Request, fn func()) bool {
	select {
	case g.slot <- struct{}{}:
		defer func() { <-g.slot }()
		fn()
		return true
	case <-time.After(g.m.listSlotWait()):
		callerError(w, http.StatusServiceUnavailable, "nex_busy")
	case <-r.Context().Done(): // the client is gone
	}
	return false
}

func (g *callerGateway) writePage(w http.ResponseWriter, items []map[string]json.RawMessage, next json.RawMessage) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": next})
}

// query parses a query that may have only the allowed parameters, each once; kind may repeat. It answers what does not pass.
func (g *callerGateway) query(w http.ResponseWriter, r *http.Request, allowed func(string) bool) (url.Values, bool) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	ok := err == nil
	for key, values := range q {
		ok = ok && allowed(key) && (len(values) == 1 || key == "kind")
	}
	if !ok {
		callerError(w, http.StatusBadRequest, "bad_query")
	}
	return q, ok
}

func oneOf(names ...string) func(string) bool {
	return func(s string) bool { return slices.Contains(names, s) }
}

func (g *callerGateway) handleGet(w http.ResponseWriter, r *http.Request) {
	q, ok := g.query(w, r, oneOf())
	if !ok {
		return
	}
	e, ok := g.owned(w, r)
	if !ok {
		return
	}
	if obj, ok := g.read(w, r, "/v1/executions/"+e.ID, q); ok {
		httpx.WriteJSON(w, http.StatusOK, callerRow(obj, g.self(r)))
	}
}

// handleList is the caller's own executions. The label narrows what the engine reads; who made a row decides. A page can come out
// empty and still have a next one.
func (g *callerGateway) handleList(w http.ResponseWriter, r *http.Request) {
	q, ok := g.query(w, r, func(key string) bool {
		name, label := strings.CutPrefix(key, "label.")
		return label && !strings.HasPrefix(name, "pdx.") || oneOf("limit", "cursor", "state", "include_archived")(key)
	})
	if !ok {
		return
	}
	p, _ := nexcallers.PrincipalFrom(r.Context())
	q.Set("label."+callerLabel, p.ID)
	labels := 0
	for key := range q {
		if strings.HasPrefix(key, "label.") {
			labels++
		}
	}
	if labels > store.MaxLabelCount { // each is a subquery, and no execution has more
		callerError(w, http.StatusBadRequest, "bad_query")
		return
	}
	page, ok := g.read(w, r, "/v1/executions", q)
	if !ok {
		return
	}
	var rows []map[string]json.RawMessage
	if json.Unmarshal(page["items"], &rows) != nil {
		callerError(w, http.StatusBadGateway, "engine_error")
		return
	}
	self, mine := g.self(r), []map[string]json.RawMessage{}
	for _, row := range rows {
		if isString(row["principal_id"], self) {
			mine = append(mine, callerRow(row, self))
		}
	}
	g.writePage(w, mine, page["next_cursor"])
}

func (g *callerGateway) handleEvents(w http.ResponseWriter, r *http.Request) {
	q, ok := g.query(w, r, oneOf("after", "limit", "kind"))
	if !ok {
		return
	}
	e, ok := g.owned(w, r)
	if !ok {
		return
	}
	if q["kind"], ok = callerKinds(q["kind"]); !ok {
		callerError(w, http.StatusBadRequest, "kind_not_allowed")
		return
	}
	page, ok := g.read(w, r, "/v1/executions/"+e.ID+"/events", q)
	if !ok {
		return
	}
	var events []map[string]json.RawMessage
	if json.Unmarshal(page["items"], &events) != nil {
		callerError(w, http.StatusBadGateway, "engine_error")
		return
	}
	given := events[:0]
	for _, e := range events {
		var kind string
		_ = json.Unmarshal(e["kind"], &kind) // one this cannot read is on no list
		if payload, ok := callerEvent(kind, e["payload"]); ok {
			e["payload"] = payload
			given = append(given, e)
		}
	}
	g.writePage(w, given, page["next_cursor"])
}

// callerEvent is an event's payload as a caller gets it; false for an event it does not. The engine was asked for the listed kinds
// only, and is not relied on for that.
func callerEvent(kind string, payload json.RawMessage) (json.RawMessage, bool) {
	if kind == "execution.terminal" {
		payload = callerTerminal(payload)
	}
	return payload, slices.Contains(callerEventKinds, kind)
}

// callerTerminal is the one event that is rewritten: how the turn ended, without detail. That is an error text of the engine's, and
// can hold a path or an account; the event itself cannot be left out, since it is how a caller learns that a turn is over.
func callerTerminal(payload json.RawMessage) json.RawMessage {
	var in map[string]json.RawMessage
	_ = json.Unmarshal(payload, &in) // one this cannot read says nothing
	out := map[string]json.RawMessage{}
	for _, f := range []string{"turn_id", "reason", "state"} {
		if v, ok := in[f]; ok {
			out[f] = v
		}
	}
	raw, _ := json.Marshal(out) // values that just decoded: cannot fail
	return raw
}

// callerKinds is the kinds to ask the engine for: all a caller may see when it names none, since no filter would mean every event
// there is. Each once, however often it was named. False when it names another.
func callerKinds(asked []string) ([]string, bool) {
	if len(asked) == 0 {
		return callerEventKinds, true
	}
	for _, k := range asked {
		if !slices.Contains(callerEventKinds, k) {
			return nil, false
		}
	}
	return slices.DeleteFunc(slices.Clone(callerEventKinds), func(k string) bool { return !slices.Contains(asked, k) }), true
}

// callerRow is an execution as a caller sees it.
func callerRow(row map[string]json.RawMessage, self string) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage, len(callerRowFields)+1)
	for _, f := range callerRowFields {
		if v, ok := row[f]; ok {
			out[f] = v
		}
	}
	if lease := callerLease(row["lease"], self); lease != nil {
		out["lease"] = lease
	}
	return out
}

// callerLease says until when the lease runs and whether it is the caller's, not whose it is. nil when there is none.
func callerLease(raw json.RawMessage, self string) json.RawMessage {
	var l *struct {
		PrincipalID string `json:"principal_id"`
		ExpiresAt   int64  `json:"expires_at"`
	}
	if json.Unmarshal(raw, &l) != nil || l == nil {
		return nil
	}
	out, _ := json.Marshal(map[string]any{"expires_at": l.ExpiresAt, "mine": l.PrincipalID == self}) // a number and a bool: cannot fail
	return out
}

func isString(raw json.RawMessage, want string) bool {
	var s string
	return json.Unmarshal(raw, &s) == nil && s == want
}
