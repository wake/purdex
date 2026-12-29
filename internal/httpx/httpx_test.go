package httpx

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestResponses(t *testing.T) {
	cases := []struct {
		name  string
		write func(http.ResponseWriter)
		code  int
		body  string
	}{
		{"json", func(w http.ResponseWriter) { WriteJSON(w, 201, map[string]int{"a": 1}) }, 201, `{"a":1}` + "\n"},
		{"error", func(w http.ResponseWriter) { WriteError(w, 404, "not_found", "no such job") }, 404, `{"error":"not_found","detail":"no such job"}` + "\n"},
		{"no detail", func(w http.ResponseWriter) { WriteError(w, 409, "busy", "") }, 409, `{"error":"busy"}` + "\n"},
		{"unencodable", func(w http.ResponseWriter) { WriteJSON(w, 201, make(chan int)) }, 201, ""},
	}
	for _, c := range cases {
		w := httptest.NewRecorder()
		c.write(w)
		// Result has the headers as sent; w.Header() would also show one set too late.
		sent := w.Result().Header.Get("Content-Type")
		if w.Code != c.code || w.Body.String() != c.body || sent != "application/json" {
			t.Errorf("%s: %d %q %q", c.name, w.Code, w.Body.String(), sent)
		}
	}
}

func TestKeepsCallerHeaders(t *testing.T) {
	w := httptest.NewRecorder()
	w.Header().Set("Cache-Control", "no-store")
	WriteError(w, 409, "busy", "")
	if got := w.Result().Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
}
