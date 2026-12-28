package control

import (
	"reflect"
	"testing"
)

func TestParseGuard(t *testing.T) {
	cases := []struct {
		line  string
		t     int64
		n     uint64
		flags int
		ok    bool
	}{
		{"%begin 1766900000 273 0", 1766900000, 273, 0, true},
		{"%end 1766900000 274 1", 1766900000, 274, 1, true},
		{"%error 1766900001 5 1", 1766900001, 5, 1, true},
		{"%begin 1 2", 0, 0, 0, false},
		{"%begin x 2 1", 0, 0, 0, false},
		{"%output %0 hi", 0, 0, 0, false},
		{"plain body", 0, 0, 0, false},
	}
	for _, c := range cases {
		tt, n, f, ok := parseGuard(c.line)
		if tt != c.t || n != c.n || f != c.flags || ok != c.ok {
			t.Errorf("parseGuard(%q) = %d %d %d %v", c.line, tt, n, f, ok)
		}
	}
}

func TestClassify(t *testing.T) {
	cases := map[string]lineKind{
		"%begin 1 2 1":          kindBegin,
		"%end 1 2 1":            kindEnd,
		"%error 1 2 1":          kindError,
		"%sessions-changed":     kindNotification,
		"%session-renamed $2 B": kindNotification,
		"hello":                 kindBody,
		"":                      kindBody,
	}
	for line, want := range cases {
		if got := classify(line); got != want {
			t.Errorf("classify(%q) = %v, want %v", line, got, want)
		}
	}
}

func TestParseNotification(t *testing.T) {
	cases := []struct {
		line string
		want Notification
	}{
		{"%sessions-changed", Notification{Name: "sessions-changed"}},
		{"%session-renamed $2 B2", Notification{Name: "session-renamed", Args: []string{"$2", "B2"}}},
		{"%unlinked-window-add @3", Notification{Name: "unlinked-window-add", Args: []string{"@3"}}},
		{"%subscription-changed topo $1 - - - : a : b", Notification{
			Name: "subscription-changed", Args: []string{"topo", "$1", "-", "-", "-"}, Value: "a : b"}},
		{"%subscription-changed topo $1 - - - : 中文\tTAB $1=0[@0(%0)]", Notification{
			Name: "subscription-changed", Args: []string{"topo", "$1", "-", "-", "-"}, Value: "中文\tTAB $1=0[@0(%0)]"}},
		{"%subscription-changed t $1 - - - : ", Notification{
			Name: "subscription-changed", Args: []string{"t", "$1", "-", "-", "-"}, Value: ""}},
	}
	for _, c := range cases {
		got := parseNotification(c.line)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("parseNotification(%q) = %#v, want %#v", c.line, got, c.want)
		}
	}
}

func TestIsOutput(t *testing.T) {
	for line, want := range map[string]bool{
		"%output %0 abc":            true,
		"%extended-output %0 1 : x": true,
		"%outputs":                  false,
		"%sessions-changed":         false,
	} {
		if got := isOutput(line); got != want {
			t.Errorf("isOutput(%q) = %v", line, got)
		}
	}
}
