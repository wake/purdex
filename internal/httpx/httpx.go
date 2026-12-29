// Package httpx holds the JSON responses every module writes the same way.
package httpx

import (
	"encoding/json"
	"net/http"
)

// WriteJSON sends v as a JSON response with the given status.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v) // the header is gone, so there is nothing left to tell the client
}

// WriteError sends {"error": code, "detail": detail}; an empty detail is left out.
func WriteError(w http.ResponseWriter, status int, code, detail string) {
	WriteJSON(w, status, struct {
		Error  string `json:"error"`
		Detail string `json:"detail,omitempty"`
	}{code, detail})
}
