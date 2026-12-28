// Package control speaks tmux control mode (-C) over a pipe.
package control

import (
	"errors"
	"slices"
	"strconv"
	"strings"
)

type lineKind int

const (
	kindBody lineKind = iota
	kindBegin
	kindEnd
	kindError
	kindNotification
)

// Notification is an out-of-block %-line. Name has no leading '%'.
type Notification struct {
	Name  string
	Args  []string // space-split fields before " : "
	Value string   // everything after the first " : "
}

// classify only looks at the prefix; whether a "%..." line inside a block is
// body is the caller's state-machine decision.
func classify(line string) lineKind {
	switch {
	case strings.HasPrefix(line, "%begin "):
		return kindBegin
	case strings.HasPrefix(line, "%end "):
		return kindEnd
	case strings.HasPrefix(line, "%error "):
		return kindError
	case strings.HasPrefix(line, "%"):
		return kindNotification
	}
	return kindBody
}

func parseGuard(line string) (t int64, n uint64, flags int, ok bool) {
	f := strings.Fields(line)
	if len(f) != 4 || (f[0] != "%begin" && f[0] != "%end" && f[0] != "%error") {
		return
	}
	t, err1 := strconv.ParseInt(f[1], 10, 64)
	n, err2 := strconv.ParseUint(f[2], 10, 64)
	flags, err3 := strconv.Atoi(f[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return 0, 0, 0, false
	}
	return t, n, flags, true
}

func parseNotification(line string) Notification {
	head, value, _ := strings.Cut(line, " : ")
	f := strings.Fields(strings.TrimPrefix(head, "%"))
	var nt Notification
	if len(f) > 0 {
		nt.Name = f[0]
		if len(f) > 1 {
			nt.Args = f[1:]
		}
	}
	nt.Value = value
	return nt
}

// isOutput reports %output / %extended-output, which are counted, not surfaced.
func isOutput(line string) bool {
	return strings.HasPrefix(line, "%output ") || strings.HasPrefix(line, "%extended-output ")
}

var (
	ErrUnsafeArg  = errors.New("control: argument contains newline")
	ErrNotAllowed = errors.New("control: command not on read allowlist")
)

// Allowlist, not denylist: a new read method goes through fork until someone adds it here.
var readAllowed = map[string]bool{
	"list-sessions": true, "ls": true,
	"list-windows": true, "lsw": true,
	"list-panes": true, "lsp": true,
	"display-message": true, "display": true,
	"has-session": true, "has": true,
	"show-options": true, "show": true,
	"show-window-options": true, "showw": true,
	"show-hooks": true,
}

// buildLine quotes every argument so the control-mode parser sees them verbatim.
func buildLine(args []string) (string, error) {
	if len(args) > 0 && args[0] == "-u" {
		args = args[1:] // the connection is already -u
	}
	if len(args) == 0 || !readAllowed[args[0]] {
		return "", ErrNotAllowed
	}
	if (args[0] == "display-message" || args[0] == "display") && !slices.Contains(args[1:], "-p") {
		return "", ErrNotAllowed // without -p the output goes to a client, not the reply
	}
	return quoteArgs(args)
}

// quoteArgs single-quotes every argument; an argument with a newline is refused.
func quoteArgs(args []string) (string, error) {
	q := make([]string, len(args))
	for i, a := range args {
		if strings.Contains(a, "\n") {
			return "", ErrUnsafeArg
		}
		q[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
	}
	return strings.Join(q, " "), nil
}

// buildSubscribe is the only way refresh-client reaches the wire, and it can only make `-B name::format`
// (never -C, which would resize windows). It is deliberately not part of readAllowed.
func buildSubscribe(name, format string) (string, error) {
	if name == "" || strings.Contains(name, ":") {
		return "", ErrUnsafeArg
	}
	return quoteArgs([]string{"refresh-client", "-B", name + "::" + format})
}
