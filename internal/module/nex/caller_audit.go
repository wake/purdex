package nex

import (
	"net/http"
	"sync"
	"time"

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

	"POST " + RoutePrefix + "/v1/executions":                   "create",
	"POST " + RoutePrefix + "/v1/executions/{id}/messages":     "send",
	"POST " + RoutePrefix + "/v1/executions/{id}/attach":       "attach",
	"POST " + RoutePrefix + "/v1/executions/{id}/attach/renew": "attach_renew",
	"DELETE " + RoutePrefix + "/v1/executions/{id}/attach":     "attach_release",
	"POST " + RoutePrefix + "/v1/executions/{id}/interrupt":    "interrupt",
	"POST " + RoutePrefix + "/v1/executions/{id}/terminate":    "terminate",
	"POST " + RoutePrefix + "/v1/executions/{id}/archive":      "archive",
}

// callerAnswer notes how a request was answered.
type callerAnswer struct {
	http.ResponseWriter
	status int
	code   string        // callerError's
	execID string        // once it is known to be the caller's
	done   bool          // the engine was asked for something that is to be written down when it worked too
	begun  bool          // it is written down already, by admitTurn
	at     time.Time     // when that was
	limit  time.Duration // for the client to take the answer; 0 for a stream that has begun
}

func (a *callerAnswer) WriteHeader(status int) {
	if a.status == 0 {
		a.status, a.at = status, time.Now()
		if a.limit > 0 { // net/http lifts it when the request is over
			_ = http.NewResponseController(a.ResponseWriter).SetWriteDeadline(time.Now().Add(a.limit))
		}
	}
	a.ResponseWriter.WriteHeader(status)
}

// Unwrap lets http.ResponseController flush and set deadlines.
func (a *callerAnswer) Unwrap() http.ResponseWriter { return a.ResponseWriter }

// audited has each request that next refuses or that did something written down, which does not hold up the request or the next one
// on its connection.
func (m *Module) audited(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a := &callerAnswer{ResponseWriter: w, limit: m.callerWriteLimit()}
		next.ServeHTTP(a, r)
		if a.status < 400 && !a.done || a.begun || m.callers == nil {
			return
		}
		action := callerActions[r.Pattern] // the mux has set it
		if action == "" {
			action = "other"
		}
		p, _ := nexcallers.PrincipalFrom(r.Context())
		e := callerdb.Entry{CallerID: p.ID, CallerName: p.Name, Action: action, ExecutionID: a.execID, Status: a.status, Code: a.code, At: a.at}
		write := m.callers.Refused
		if a.status < 400 {
			write = m.callers.Done
		}
		if !m.auditSoon(write, e) {
			m.logf("nex: caller %s: %s, answered %d, is not audited: too many wait for the database", e.CallerID, e.Action, e.Status)
		}
	})
}

// auditSoon has e written down without waiting for the database, unless too many wait for it already.
func (m *Module) auditSoon(write func(callerdb.Entry) error, e callerdb.Entry) bool {
	select {
	case m.auditing.queue <- func() {
		if err := write(e); err != nil {
			m.logf("nex: caller %s: auditing %s, answered %d: %v", e.CallerID, e.Action, e.Status, err) // the store's errors carry no content
		}
	}:
		return true
	default:
		return false
	}
}

const (
	auditQueue    = 64
	auditStopWait = 2 * time.Second
)

// auditWriter writes what is queued, one at a time.
type auditWriter struct {
	queue      chan func()
	stop, done chan struct{}
	once       sync.Once
}

func newAuditWriter() *auditWriter {
	a := &auditWriter{queue: make(chan func(), auditQueue), stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(a.done)
		for {
			select {
			case write := <-a.queue:
				write()
			case <-a.stop:
				for {
					select {
					case write := <-a.queue:
						write()
					default:
						return
					}
				}
			}
		}
	}()
	return a
}

// close waits for what is queued, but not long. The queue stays open: a request can outlive the server's shutdown.
func (a *auditWriter) close() {
	a.once.Do(func() { close(a.stop) })
	select {
	case <-a.done:
	case <-time.After(auditStopWait):
	}
}

// auditAdmin writes down what the admin did about a caller, which stands whether or not this can.
func (m *Module) auditAdmin(action string, c callerdb.Caller, status int) {
	if err := m.callers.Record(callerdb.Entry{CallerID: c.ID, CallerName: c.Name, Action: action, Status: status}); err != nil {
		m.logf("nex: caller %s: auditing %s: %v", c.ID, action, err)
	}
}
