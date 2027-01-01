package nex

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/nexcallers"
	"lab.protype.tw/wake/nexen/store"
)

// callerWrite is a route that changes one of a caller's executions without starting a turn (caller token spec §5.2).
type callerWrite struct {
	required, optional []string // the members of the body
	answer             []string // the members of the engine's answer that are passed on
	stop               bool     // it always has to work: it waits for nothing that is being started or read
	routine            bool     // it is done over and over, so the audit has only those that are refused
	limit              func(*Module) time.Duration
}

func engineOpLimit(m *Module) time.Duration { return m.engineOpTimeout }

var (
	writeAttach = callerWrite{required: []string{"mode"}, answer: []string{"mode", "lease_id", "expires_at", "stream_url", "cursor", "state"},
		limit: engineOpLimit}
	writeRenew     = callerWrite{required: []string{"lease_id"}, answer: []string{"mode", "lease_id", "expires_at"}, routine: true, limit: engineOpLimit}
	writeRelease   = callerWrite{required: []string{"lease_id"}, answer: []string{"released"}, limit: engineOpLimit}
	writeArchive   = callerWrite{required: []string{"archived"}, optional: []string{"lease_id"}, answer: []string{"archived"}, limit: engineOpLimit}
	writeInterrupt = callerWrite{required: []string{"lease_id"}, optional: []string{"turn_id"}, answer: []string{"turn_id", "state", "reason"},
		stop: true, limit: func(m *Module) time.Duration { return m.engineInterruptTimeout }}
	writeTerminate = callerWrite{required: []string{"lease_id"}, answer: []string{"terminated"},
		stop: true, limit: func(m *Module) time.Duration { return m.engineTerminateTimeout }}
)

// callerBody reads the body of a request. Until then the connection is as callerHandler left it: nothing more is read from it, and it
// closes with the answer. Once the body is there it is an ordinary one again: net/http lifts the deadline to watch for the client to leave.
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
	count, slot := &g.requests, g.slot
	if cw.stop {
		count, slot = &g.stops, g.stopSlot
	}
	return count.limited(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := g.query(w, r, oneOf()); !ok {
			return
		}
		body, ref := g.m.callerBody(w, r)
		if ref == nil {
			body, ref = cw.request(body)
		}
		if ref != nil {
			ref.write(w)
			return
		}
		e, ok := g.owned(w, r, slot)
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
	})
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
	if a, ok := w.(*callerAnswer); ok {
		a.done = !cw.routine
	}
	return g.ask(r, cw, e.ID, body)
}

// ask sends the engine a new request, which goes on when the client leaves: what was begun gets its outcome.
func (g *callerGateway) ask(r *http.Request, cw callerWrite, id string, body []byte) (map[string]json.RawMessage, *refusal) {
	ctx, cancel := detachedContext(r.Context(), cw.limit(g.m))
	defer cancel()
	_, tail, _ := strings.Cut(r.Pattern, "{id}") // the mux's own words, and not the caller's path
	req, err := http.NewRequestWithContext(ctx, r.Method, RoutePrefix+"/v1/executions/"+id+tail, bytes.NewReader(body))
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
