package nex

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"time"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
	"lab.protype.tw/wake/nexen/store"
)

// callerWrite is a route that changes one of a caller's executions without starting a turn (caller token spec §5.2).
type callerWrite struct {
	method, tail       string
	required, optional []string // the members of the body
	answer             []string // the members of the engine's answer that are passed on
	stop               bool     // it always has to work: it waits for nothing that is being started, nor for the audit
	limit              func(*Module) time.Duration
}

func engineOpLimit(m *Module) time.Duration { return m.engineOpTimeout }

var callerWrites = []callerWrite{
	{method: "POST", tail: "/attach", required: []string{"mode"}, limit: engineOpLimit,
		answer: []string{"mode", "lease_id", "expires_at", "stream_url", "cursor", "state"}},
	{method: "POST", tail: "/attach/renew", required: []string{"lease_id"}, answer: []string{"mode", "lease_id", "expires_at"}, limit: engineOpLimit},
	{method: "DELETE", tail: "/attach", required: []string{"lease_id"}, answer: []string{"released"}, limit: engineOpLimit},
	{method: "POST", tail: "/archive", required: []string{"archived"}, optional: []string{"lease_id"}, answer: []string{"archived"}, limit: engineOpLimit},
	{method: "POST", tail: "/interrupt", required: []string{"lease_id"}, optional: []string{"turn_id"}, answer: []string{"turn_id", "state", "reason"},
		stop: true, limit: func(m *Module) time.Duration { return m.engineInterruptTimeout }},
	{method: "POST", tail: "/terminate", required: []string{"lease_id"}, answer: []string{"terminated"},
		stop: true, limit: func(m *Module) time.Duration { return m.engineTerminateTimeout }},
}

// callerBody reads the body of a request. Until then the connection is as callerHandler left it: nothing more is read from it, and it
// closes with the answer. Once the body is there it is an ordinary one again.
func (m *Module) callerBody(w http.ResponseWriter, r *http.Request) ([]byte, *refusal) {
	tooLarge := &refusal{Status: http.StatusRequestEntityTooLarge, Code: "body_too_large"}
	if r.ContentLength > callerBodyMax {
		return nil, tooLarge
	}
	conn := http.NewResponseController(w)
	_ = conn.SetReadDeadline(time.Now().Add(m.callerWriteLimit()))
	body, err := io.ReadAll(io.LimitReader(r.Body, callerBodyMax+1))
	if err != nil || len(body) > callerBodyMax {
		_ = conn.SetReadDeadline(time.Now())
		if err != nil {
			return nil, badRequest("bad_request")
		}
		return nil, tooLarge
	}
	_ = conn.SetReadDeadline(time.Time{}) // from here on the server watches for the client to leave, which the deadline would look like
	w.Header().Del("Connection")
	return body, nil
}

// request checks what a caller asks for and makes the engine's request of it.
func (cw callerWrite) request(body []byte) ([]byte, *refusal) {
	in, ref := strictObject(body, slices.Concat(cw.required, cw.optional)...)
	if ref != nil {
		return nil, ref
	}
	for _, name := range cw.required {
		if in[name] == nil {
			return nil, badRequest("bad_request")
		}
	}
	for name, raw := range in {
		_, ok := jsonString(raw)
		if name == "archived" {
			ok = string(raw) == "true" || string(raw) == "false"
		}
		if !ok {
			return nil, badRequest("bad_request")
		}
	}
	return rawJSON(in), nil
}

func (g *callerGateway) handleWrite(cw callerWrite) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, ref := g.m.callerBody(w, r)
		if ref == nil {
			body, ref = cw.request(body)
		}
		if ref != nil {
			ref.write(w)
			return
		}
		e, ok := g.owned(w, r)
		if !ok {
			return
		}
		out, ref := g.write(w, r, cw, e, body)
		switch {
		case ref != nil:
			ref.write(w)
		case out != nil:
			httpx.WriteJSON(w, http.StatusOK, out)
		}
	}
}

// write has the engine do it, and returns what the caller is told; neither when the client left before anything was done. The caller's
// lock is free again by then, so a client that is slow to take the answer does not keep it.
func (g *callerGateway) write(w http.ResponseWriter, r *http.Request, cw callerWrite, e store.Execution, body []byte) (map[string]json.RawMessage, *refusal) {
	p, _ := nexcallers.PrincipalFrom(r.Context())
	action := callerActions[r.Pattern]
	if !cw.stop {
		ctx, cancel := context.WithTimeout(r.Context(), g.m.callerEngineLimit())
		unlock, err := g.m.lockCaller(ctx, p.ID)
		cancel()
		if r.Context().Err() != nil {
			if err == nil {
				unlock()
			}
			return nil, nil
		}
		if err != nil {
			return nil, &refusal{Status: http.StatusServiceUnavailable, Code: "nex_busy"}
		}
		defer unlock()
		if _, ref := g.m.validCaller(p.ID, action); ref != nil {
			return nil, ref
		}
	}
	auditID, err := g.m.callers.Begin(callerdb.Entry{CallerID: p.ID, CallerName: p.Name, Action: action, ExecutionID: e.ID})
	begun := err == nil
	if !begun {
		ref := g.m.auditFailed(p.ID, action, err)
		if !cw.stop {
			return nil, ref
		}
	}
	out, ref := g.ask(r, cw, e.ID, body)
	if begun {
		status, code := http.StatusOK, ""
		if ref != nil {
			status, code = ref.Status, ref.Code
		}
		if a, ok := w.(*callerAnswer); ok {
			a.begun = true
		}
		if err := g.m.callers.Finish(auditID, e.ID, status, code); err != nil {
			g.m.auditFailed(p.ID, action, err)
		}
	}
	return out, ref
}

// ask sends the engine a new request, which goes on when the client leaves: what was begun gets its outcome.
func (g *callerGateway) ask(r *http.Request, cw callerWrite, id string, body []byte) (map[string]json.RawMessage, *refusal) {
	ctx, cancel := detachedContext(r.Context(), cw.limit(g.m))
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, cw.method, RoutePrefix+"/v1/executions/"+id+cw.tail, bytes.NewReader(body))
	if err != nil {
		return nil, badRequest("bad_request")
	}
	req.Header.Set("Content-Type", "application/json")
	panicked, res := false, newBufferedResponse(listBodyLimit)
	http.StripPrefix(RoutePrefix, recoverer(func(string, ...any) {
		panicked = true
		g.log(r, "the engine panicked")
	}, g.m.sys.handler)).ServeHTTP(res, req)
	switch {
	case panicked:
		return nil, &refusal{Status: http.StatusInternalServerError, Code: "engine_error"}
	case res.code()/100 != 2 && ctx.Err() != nil:
		g.log(r, "the engine took too long")
		return nil, &refusal{Status: http.StatusGatewayTimeout, Code: "engine_timeout"}
	case res.code()/100 != 2:
		return nil, engineRefusal(res)
	}
	obj, err := decodeObject(res.body.Bytes())
	if err != nil || res.overflow {
		return nil, &refusal{Status: http.StatusBadGateway, Code: "engine_error"}
	}
	out := map[string]json.RawMessage{}
	for _, name := range cw.answer {
		if v, there := obj[name]; there {
			out[name] = v
		}
	}
	return out, nil
}
