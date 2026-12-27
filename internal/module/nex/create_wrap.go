package nex

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"

	"lab.protype.tw/wake/nexen/store"
)

// createBodyMax must equal the engine's create-request cap (api/attachments.go maxRequestBytes),
// which it only publishes as capabilities send.max_request_bytes; TestCreateBodyMaxMatchesEngineCapabilities pins it.
const createBodyMax = 32 << 20

// handleCreateExecution guards POST /v1/executions: a request that resumes a conversation somebody
// already holds is refused here (same 409/503 as handoff); every other request reaches next
// with its body byte for byte as sent, so the engine keeps answering its own errors. The id is found the way
// the engine finds it, so nothing the engine would create from slips past the check.
func (m *Module) handleCreateExecution(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		head, _ := io.ReadAll(io.LimitReader(r.Body, createBodyMax+1))
		// The engine reads the same bytes and meets the same end: the rest of a body over the cap, or the read error again.
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
		var req struct {
			ResumeSessionID string `json:"resume_session_id"`
		}
		// Read as the engine reads it (its decodeCappedBody): the first JSON value, whatever follows it, even a failed read.
		// A body over the cap is never created from (the engine answers 413 or 400), so it is not looked at.
		// The engine stores the id lower-cased; the owner lookups compare it as given.
		sid := ""
		if len(head) <= createBodyMax && json.NewDecoder(bytes.NewReader(head)).Decode(&req) == nil {
			sid = store.NormalizeResumeSessionID(req.ResumeSessionID)
		}
		if sid == "" || store.ValidateResumeSessionID(sid) != nil {
			next.ServeHTTP(w, r)
			return
		}
		// Same lock as handoff and the other transfers, held until the engine has answered.
		key := sidLockKey(sid)
		if !m.locks.TryLock(key) {
			writeHandoffError(w, http.StatusConflict, "transfer_in_progress", "this conversation is being moved already",
				map[string]any{"session_id": sid})
			return
		}
		defer m.locks.Unlock(key)
		if herr := m.checkOwners(r.Context(), sid, "", ""); herr != nil {
			herr.write(w)
			return
		}
		next.ServeHTTP(w, r)
	})
}
