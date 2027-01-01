package nex

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/wake/purdex/internal/httpx"
)

// callerWrite is a route that changes something (caller token spec §5.2).
type callerWrite struct {
	required, optional []string // the members of the body
	answer             []string // the members of the engine's answer that are passed on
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
		limit: func(m *Module) time.Duration { return m.engineInterruptTimeout }}
	writeTerminate = callerWrite{required: []string{"lease_id"}, answer: []string{"terminated"},
		limit: func(m *Module) time.Duration { return m.engineTerminateTimeout }}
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

// handleWrite is a route that starts no turn. It waits for nothing that is being started: to stop an execution its caller may first
// have to attach to it. Nor does a revocation wait for it, since none of this costs anything.
func (g *callerGateway) handleWrite(cw callerWrite) http.HandlerFunc {
	return g.controls.limited(func(w http.ResponseWriter, r *http.Request) {
		body, ok := g.bodyOf(w, r)
		if !ok {
			return
		}
		body, ref := cw.request(body)
		if ref != nil {
			ref.write(w)
			return
		}
		e, ok := g.owned(w, r, g.controlSlot)
		if !ok {
			return
		}
		if a, ok := w.(*callerAnswer); ok {
			a.done = !cw.routine
		}
		out, ref := g.ask(r, cw, e.ID, body)
		if ref != nil {
			ref.write(w)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	})
}

// bodyOf is the body of a request that has no query. False when it is answered.
func (g *callerGateway) bodyOf(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	if _, ok := g.query(w, r, oneOf()); !ok {
		return nil, false
	}
	body, ref := g.m.callerBody(w, r)
	if ref != nil {
		ref.write(w)
	}
	return body, ref == nil
}

// ask sends the engine a new request, which goes on when the client leaves: what was begun gets its outcome. It returns what the
// caller is told; or the refusal, and with it only what the audit is to know.
func (g *callerGateway) ask(r *http.Request, cw callerWrite, id string, body []byte) (map[string]json.RawMessage, *refusal) {
	ctx, cancel := detachedContext(r.Context(), cw.limit(g.m))
	defer cancel()
	_, path, _ := strings.Cut(r.Pattern, " ") // the mux's own words, and not the caller's path
	req, err := http.NewRequestWithContext(ctx, r.Method, strings.Replace(path, "{id}", id, 1), bytes.NewReader(body))
	if err != nil {
		return nil, badRequest("bad_request")
	}
	req.Header.Set("Content-Type", "application/json")
	panicked, res := false, newBufferedResponse(listBodyLimit)
	http.StripPrefix(RoutePrefix, recoverer(func(string, ...any) {
		panicked = true
		g.log(r, "the engine panicked")
	}, g.m.sys.handler)).ServeHTTP(res, req)
	obj, err := decodeObject(res.body.Bytes())
	made := map[string]json.RawMessage{} // what there is now although it failed, for the audit
	if id, _ := jsonString(obj["id"]); ulidPattern.MatchString(id) {
		made["id"] = obj["id"]
	}
	switch {
	case panicked:
		return nil, &refusal{Status: http.StatusInternalServerError, Code: "engine_error"}
	case res.code()/100 != 2 && ctx.Err() != nil:
		g.log(r, "the engine took too long")
		return made, &refusal{Status: http.StatusGatewayTimeout, Code: "engine_timeout"}
	case res.code()/100 != 2:
		return made, engineRefusal(res)
	}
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
