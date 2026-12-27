package nex

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
)

// createBodyMax must equal the engine's create-request cap (api/attachments.go maxRequestBytes),
// which it only publishes as capabilities send.max_request_bytes; TestCreateBodyMaxMatchesEngineCapabilities pins it.
const createBodyMax = 32 << 20

// handleCreateExecution guards POST /v1/executions: a request that resumes a conversation somebody
// already holds is refused here (same 409/503 as handoff); every other request reaches next
// with its body byte for byte as sent, so the engine keeps answering its own errors.
func (m *Module) handleCreateExecution(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		head, _ := io.ReadAll(io.LimitReader(r.Body, createBodyMax+1))
		if len(head) > createBodyMax {
			r.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
			next.ServeHTTP(w, r)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(head))
		var req struct {
			ResumeSessionID string `json:"resume_session_id"`
		}
		if json.Unmarshal(head, &req) == nil && req.ResumeSessionID != "" {
			if herr := m.checkOwners(r.Context(), req.ResumeSessionID, "", ""); herr != nil {
				writeHandoffError(w, herr.status, herr.code, herr.msg, herr.detail)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
