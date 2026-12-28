package main

import (
	"testing"

	"github.com/wake/purdex/internal/config"
)

func TestNewTmuxExecutor(t *testing.T) {
	t.Cleanup(func() { config.SetTmuxInstanceSource(nil) })
	cases := map[string]bool{"off": false, "": true, "on": true, "OFF": true}
	for v, wantConn := range cases {
		ex, ctl := newTmuxExecutor(func(string) string { return v })
		if ex == nil {
			t.Fatalf("%q: nil executor", v)
		}
		if (ctl != nil) != wantConn {
			t.Fatalf("%q: conn=%v, want %v", v, ctl != nil, wantConn)
		}
		if wantConn && ex.Control() != ctl {
			t.Fatalf("%q: executor not wired to the connection", v)
		}
	}
}
