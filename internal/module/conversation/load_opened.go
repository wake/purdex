package conversation

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/wake/purdex/internal/store"
)

const (
	maxOpenedBody = 1 << 10
	maxOpenedMs   = 3_600_000
)

type openedRequest struct {
	View      string  `json:"view"`
	Ms        float64 `json:"ms"`
	ResolveMs float64 `json:"resolve_ms"`
	Outcome   string  `json:"outcome"`
	Held      bool    `json:"held"`
	First     bool    `json:"first"`
}

func (o openedRequest) valid() bool {
	inRange := func(ms float64) bool { return ms >= 0 && ms <= maxOpenedMs }
	return (o.View == "deck" || o.View == "chat") && (o.Outcome == "shown" || o.Outcome == "failed" || o.Outcome == "left") &&
		inRange(o.Ms) && inRange(o.ResolveMs)
}

// handleOpened takes what the App saw of one conversation becoming visible (load measurement spec §3).
func (m *Module) handleOpened(w http.ResponseWriter, r *http.Request) {
	at := time.Now().UnixMilli()
	p, ok := m.provider(r.PathValue("provider"))
	if !ok {
		writeError(w, http.StatusNotFound, "provider_unsupported")
		return
	}
	sid := r.PathValue("session_id")
	if !sessionIDRe.MatchString(sid) {
		writeError(w, http.StatusBadRequest, "bad_session_id")
		return
	}
	var raw json.RawMessage // size and "exactly one value" are decodeBodyMax's; the fields are checked strictly below
	if status, code := decodeBodyMax(w, r, &raw, maxOpenedBody); code != "" {
		writeError(w, status, code)
		return
	}
	var in openedRequest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || !in.valid() {
		writeError(w, http.StatusBadRequest, "bad_json")
		return
	}
	if m.loads != nil {
		row := store.ConversationOpen{At: at, Provider: p.name, SessionID: sid, View: in.View, Ms: in.Ms, ResolveMs: in.ResolveMs,
			Outcome: in.Outcome, Held: in.Held, First: in.First}
		s := m.loads.store
		m.loads.send(func(ctx context.Context) error { return s.AddOpen(ctx, row) })
	}
	w.WriteHeader(http.StatusNoContent)
}
