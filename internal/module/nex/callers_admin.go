package nex

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"

	"github.com/gorilla/websocket"
	"lab.protype.tw/wake/nexen/sandbox"

	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// The management of scoped callers (caller token spec §4.3): the admin token only. It works without an engine, so a token can be
// revoked whatever state that is in. The token is in the answer to a create and nowhere else.

const (
	callersDBFile = "nex_callers.db"
	callersPath   = "/api/nex-callers"
	callersBody   = 8 << 10

	auditPage    = 100 // entries, unless the request says how many
	auditPageMax = 500

	defaultCallerRunning  = 2
	defaultCallerTurns    = 30
	defaultCallerTurnSecs = 300
)

// openCallers opens the callers' database. A failure leaves the engine alone: only these routes answer 503.
func (m *Module) openCallers(dataDir string) {
	dir, err := filepath.EvalSymlinks(dataDir)
	var st *callerdb.Store
	if err == nil { // the resolved path: SQLite opens it again for each new connection
		m.callersDataDir = dir
		st, err = callerdb.Open(filepath.Join(dir, callersDBFile), m.callerTime)
	}
	if err != nil {
		m.logf("nex: scoped callers unavailable: %v", err)
		return
	}
	m.callers, m.auditing = st, newAuditWriter()
	m.core.Registry.Register(CallerAuthKey, callerAuth{st})
}

func (m *Module) registerCallerAdmin(mux *http.ServeMux) {
	mux.HandleFunc("POST "+callersPath, m.callersAdmin(m.handleCreateCaller))
	mux.HandleFunc("GET "+callersPath, m.callersAdmin(m.handleListCallers))
	mux.HandleFunc("GET "+callersPath+"/{id}/audit", m.callersAdmin(m.handleCallerAudit))
	mux.HandleFunc("DELETE "+callersPath+"/{id}", m.callersAdmin(m.handleRevokeCaller))
}

// callersAdmin lets only the admin's bearer through. A device or a caller has no admin mark. A one-time ticket the admin made does,
// but it is taken only on a WebSocket handshake, and nothing here is one.
func (m *Module) callersAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !devices.IsAdmin(r.Context()) || websocket.IsWebSocketUpgrade(r) {
			httpx.WriteError(w, http.StatusForbidden, "admin_only", "managing callers needs the admin token")
			return
		}
		if m.callers == nil {
			httpx.WriteError(w, http.StatusServiceUnavailable, "nex_callers_unavailable", "the callers' database is not open")
			return
		}
		next(w, r)
	}
}

type callerLimits struct {
	MaxRunning      int `json:"max_running"`
	MaxTurnsPerHour int `json:"max_turns_per_hour"`
	MaxTurnSeconds  int `json:"max_turn_seconds"`
}

type callerView struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Dir           string   `json:"dir"`
	Models        []string `json:"models"`
	Efforts       []string `json:"efforts"`
	WritablePaths []string `json:"writable_paths"`
	callerLimits
	CreatedAt int64 `json:"created_at"`
}

func viewCaller(c callerdb.Caller) callerView {
	return callerView{ID: c.ID, Name: c.Name, Dir: c.Dir, Models: c.Models, Efforts: c.Efforts, WritablePaths: append([]string{}, c.WritablePaths...),
		callerLimits: callerLimits{c.MaxRunning, c.MaxTurnsPerHour, c.MaxTurnSeconds}, CreatedAt: c.CreatedAt}
}

type createCallerRequest struct {
	Name          string   `json:"name"`
	Dir           string   `json:"dir"`
	Models        []string `json:"models"`
	Efforts       []string `json:"efforts"`
	WritablePaths []string `json:"writable_paths"`
	// Set to the defaults before decoding, so a member that is left out keeps its default and a null makes it nil.
	MaxRunning      *int `json:"max_running"`
	MaxTurnsPerHour *int `json:"max_turns_per_hour"`
	MaxTurnSeconds  *int `json:"max_turn_seconds"`
}

// problem is what is wrong with the request, or "". The name and the directory are checked where they are used.
func (q createCallerRequest) problem() string {
	for member, words := range map[string][]string{"models": q.Models, "efforts": q.Efforts} {
		if len(words) == 0 {
			return member + " needs at least one entry"
		}
		for _, s := range words {
			// they become arguments of the claude command line
			if s == "" || s[0] == '-' || strings.ContainsFunc(s, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
				return member + " has an entry that is empty, starts with - or has a space or control character"
			}
		}
	}
	for _, n := range []*int{q.MaxRunning, q.MaxTurnsPerHour, q.MaxTurnSeconds} {
		if n == nil || *n < 1 {
			return "max_running, max_turns_per_hour and max_turn_seconds must be at least 1"
		}
	}
	if err := sandbox.ValidateWritablePaths(q.WritablePaths); err != nil {
		return err.Error()
	}
	for _, p := range q.WritablePaths {
		if path.Clean(p) != p { // Nexen takes "./a"; a delegation is compared with the list by its text
			return "writable_paths entries must be written plainly, without ./"
		}
	}
	return ""
}

func (m *Module) handleCreateCaller(w http.ResponseWriter, r *http.Request) {
	bad := func(code, detail string) { httpx.WriteError(w, http.StatusBadRequest, code, detail) }
	running, turns, secs := defaultCallerRunning, defaultCallerTurns, defaultCallerTurnSecs
	req := &createCallerRequest{MaxRunning: &running, MaxTurnsPerHour: &turns, MaxTurnSeconds: &secs}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, callersBody))
	dec.DisallowUnknownFields()
	err := dec.Decode(&req) // a JSON null makes req nil
	if err == nil {
		if _, more := dec.Token(); more != io.EOF {
			err = errors.Join(errors.New("something follows the object"), more)
		}
	}
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "body_too_large", "")
		return
	case err != nil || req == nil:
		bad("bad_request", "the body is not the expected JSON object")
		return
	}
	if p := req.problem(); p != "" {
		bad("bad_request", p)
		return
	}
	dir, err := m.checkCallerDir(req.Dir)
	if err != nil {
		bad("dir_not_allowed", err.Error())
		return
	}
	c, token, err := m.callers.Create(callerdb.Spec{Name: req.Name, Dir: dir, Models: req.Models, Efforts: req.Efforts, WritablePaths: req.WritablePaths,
		MaxRunning: *req.MaxRunning, MaxTurnsPerHour: *req.MaxTurnsPerHour, MaxTurnSeconds: *req.MaxTurnSeconds})
	switch {
	case errors.Is(err, callerdb.ErrBadName):
		bad("bad_request", err.Error())
	case errors.Is(err, callerdb.ErrNameInUse):
		httpx.WriteError(w, http.StatusConflict, "name_in_use", err.Error())
	case errors.Is(err, callerdb.ErrDirOverlaps):
		httpx.WriteError(w, http.StatusConflict, "dir_overlaps", err.Error())
	case err != nil:
		m.callersFailed(w, "create", err)
	default:
		m.logf("nex: caller %s (%s) created", c.ID, c.Name)
		m.auditAdmin("caller_create", c, http.StatusCreated)
		httpx.WriteJSON(w, http.StatusCreated, struct {
			callerView
			Token string `json:"token"`
		}{viewCaller(c), token})
	}
}

func (m *Module) handleListCallers(w http.ResponseWriter, _ *http.Request) {
	all, err := m.callers.List()
	if err != nil {
		m.callersFailed(w, "list", err)
		return
	}
	type row struct {
		callerView
		LastUsedAt int64 `json:"last_used_at"`
		RevokedAt  int64 `json:"revoked_at"`
	}
	items := make([]row, len(all))
	for i, c := range all {
		items[i] = row{viewCaller(c), c.LastUsedAt, c.RevokedAt}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (m *Module) handleCallerAudit(w http.ResponseWriter, r *http.Request) {
	limit, before := int64(auditPage), int64(0)
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		query = url.Values{"": {""}} // refused below
	}
	for name, v := range query {
		n, err := strconv.ParseInt(v[0], 10, 64)
		switch {
		case err != nil || n < 1 || len(v) != 1:
		case name == "limit" && n <= auditPageMax:
			limit = n
			continue
		case name == "before":
			before = n
			continue
		}
		httpx.WriteError(w, http.StatusBadRequest, "bad_query", "limit is 1 to "+strconv.Itoa(auditPageMax)+", before is an id")
		return
	}
	id := r.PathValue("id")
	_, err = m.callers.Get(id)
	if errors.Is(err, callerdb.ErrNotFound) {
		httpx.WriteError(w, http.StatusNotFound, "caller_not_found", "")
		return
	}
	var rows []callerdb.AuditRow
	if err == nil {
		rows, err = m.callers.Audit(id, before, int(limit)+1) // one more tells whether there are more
	}
	if err != nil {
		m.callersFailed(w, "audit", err)
		return
	}
	type row struct {
		ID          int64  `json:"id"`
		At          int64  `json:"at"`
		Action      string `json:"action"`
		ExecutionID string `json:"execution_id"`
		Status      int    `json:"status"` // 0: no outcome is known
		Code        string `json:"code"`
		Dropped     int    `json:"dropped"`
	}
	more := len(rows) > int(limit)
	items := make([]row, min(len(rows), int(limit)))
	for i := range items {
		e := rows[i]
		items[i] = row{e.ID, e.At.UnixMilli(), e.Action, e.ExecutionID, e.Status, e.Code, e.Dropped}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "more": more})
}

func (m *Module) handleRevokeCaller(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	revoked, err := m.callers.Revoke(id)
	switch {
	case errors.Is(err, callerdb.ErrNotFound):
		httpx.WriteError(w, http.StatusNotFound, "caller_not_found", "")
	case err != nil:
		m.callersFailed(w, "revoke", err)
	default:
		m.callerStreams.closeAll(id) // after the write: a stream that opens now sees it
		c, _ := m.callers.Get(id)    // for its name
		c.ID = id
		if revoked {
			m.logf("nex: caller %s revoked", id)
			m.auditAdmin("caller_revoke", c, http.StatusOK)
		}
		out := m.stopRevoked(c) // again when it was revoked before: what failed can be tried once more
		out.Revoked = revoked
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func (m *Module) callersFailed(w http.ResponseWriter, what string, err error) {
	m.logf("nex: callers: %s: %v", what, err) // the store's errors carry neither a token nor a hash
	httpx.WriteError(w, http.StatusInternalServerError, "store_failed", "")
}
