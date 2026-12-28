package control

import (
	"errors"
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
func TestBuildLineQuoting(t *testing.T) {
	cases := []struct{ arg, want string }{
		{"a\tb", "'a\tb'"},
		{"it's", `'it'\''s'`},
		{"x; kill-server", "'x; kill-server'"},
		{"$HOME", "'$HOME'"},
		{"~/x", "'~/x'"},
		{"{brace}", "'{brace}'"},
		{`#{s/\t/ /:session_name}`, `'#{s/\t/ /:session_name}'`},
		{`a\b`, `'a\b'`},
		{`say "hi"`, `'say "hi"'`},
		{"中文 session", "'中文 session'"},
	}
	for _, c := range cases {
		got, err := buildLine([]string{"display-message", "-p", c.arg})
		if err != nil {
			t.Fatalf("%q: %v", c.arg, err)
		}
		if want := "'display-message' '-p' " + c.want; got != want {
			t.Errorf("%q: got %s want %s", c.arg, got, want)
		}
	}
}

func TestBuildLineErrors(t *testing.T) {
	if _, err := buildLine([]string{"list-sessions", "-F", "a\nb"}); err != ErrUnsafeArg {
		t.Errorf("newline: %v", err)
	}
	for _, args := range [][]string{
		nil, {}, {"capture-pane", "-p"}, {"show-buffer"}, {"save-buffer", "x"}, {"send-keys", "a"}, {"info"},
		{"display-message", "x"}, {"display", "-d", "0", "x"}, {"-L", "x", "list-sessions"},
		{"-S", "x", "list-sessions"}, {"-f", "x", "list-sessions"}, {"-u"}, {"-u", "-L", "x", "ls"},
	} {
		if _, err := buildLine(args); err != ErrNotAllowed {
			t.Errorf("%v: err=%v, want ErrNotAllowed", args, err)
		}
	}
}

func TestBuildLineAllowed(t *testing.T) {
	for _, sub := range []string{"list-sessions", "ls", "list-windows", "lsw", "list-panes", "lsp",
		"has-session", "has", "show-options", "show", "show-window-options", "showw", "show-hooks"} {
		if _, err := buildLine([]string{sub}); err != nil {
			t.Errorf("%s: %v", sub, err)
		}
	}
	for _, sub := range []string{"display-message", "display"} {
		if _, err := buildLine([]string{sub, "-p", "x"}); err != nil {
			t.Errorf("%s -p: %v", sub, err)
		}
	}
	got, err := buildLine([]string{"-u", "list-sessions"})
	if err != nil || got != "'list-sessions'" {
		t.Errorf("-u strip: %q %v", got, err)
	}
}

func TestRefreshClientNotOnReadAllowlist(t *testing.T) {
	if _, err := buildLine([]string{"refresh-client", "-C", "10x10"}); !errors.Is(err, ErrNotAllowed) {
		t.Fatalf("buildLine refresh-client = %v, want ErrNotAllowed", err)
	}
	line, err := buildSubscribe("topo", "#{x}")
	if err != nil || line != `'refresh-client' '-B' 'topo::#{x}'` {
		t.Fatalf("buildSubscribe = %q, %v", line, err)
	}
	for _, bad := range [][2]string{{"a:b", "x"}, {"", "x"}, {"a", "x\ny"}} {
		if _, err := buildSubscribe(bad[0], bad[1]); err == nil {
			t.Fatalf("buildSubscribe(%q) accepted", bad)
		}
	}
}
