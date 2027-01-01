package nex

import (
	"net/http"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
)

// callerActions is what the audit calls the gateway's routes. A request for anything else is "other": its path is the caller's own
// words, which the audit does not hold (caller token spec §10).
var callerActions = map[string]string{
	"GET " + RoutePrefix + "/v1/executions":             "list",
	"GET " + RoutePrefix + "/v1/executions/{id}":        "get",
	"GET " + RoutePrefix + "/v1/executions/{id}/events": "events",
	"GET " + RoutePrefix + "/v1/capabilities":           "capabilities",
	"GET " + RoutePrefix + "/v1/events":                 "stream",
}

// callerAnswer notes how a request was answered.
type callerAnswer struct {
	http.ResponseWriter
	status int
	code   string // callerError's
	execID string // once it is known to be the caller's
}

func (a *callerAnswer) WriteHeader(status int) {
	if a.status == 0 {
		a.status = status
	}
	a.ResponseWriter.WriteHeader(status)
}

// Unwrap lets http.ResponseController flush and set deadlines.
func (a *callerAnswer) Unwrap() http.ResponseWriter { return a.ResponseWriter }

// audited writes down each request that next refuses, after the answer: the database may be busy. That it cannot is logged and no
// more.
func (m *Module) audited(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a := &callerAnswer{ResponseWriter: w}
		next.ServeHTTP(a, r)
		if a.status < 400 || m.callers == nil {
			return
		}
		_ = http.NewResponseController(w).Flush()
		action := callerActions[r.Pattern] // the mux has set it
		if action == "" {
			action = "other"
		}
		p, _ := nexcallers.PrincipalFrom(r.Context())
		e := callerdb.Entry{CallerID: p.ID, CallerName: p.Name, Action: action, ExecutionID: a.execID, Status: a.status, Code: a.code}
		select {
		case m.auditing <- struct{}{}:
			defer func() { <-m.auditing }()
		default:
			m.logf("nex: caller %s: a refused %s is not audited: too many wait for the database", p.ID, action)
			return
		}
		if err := m.callers.Refused(e); err != nil {
			m.logf("nex: caller %s: auditing a refused %s: %v", p.ID, action, err) // the store's errors carry no content
		}
	})
}

// auditAdmin writes down what the admin did about a caller, which stands whether or not this can.
func (m *Module) auditAdmin(action string, c callerdb.Caller, status int) {
	if err := m.callers.Record(callerdb.Entry{CallerID: c.ID, CallerName: c.Name, Action: action, Status: status}); err != nil {
		m.logf("nex: caller %s: auditing %s: %v", c.ID, action, err)
	}
}
