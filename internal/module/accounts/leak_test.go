package accounts

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func (e *env) events() []string {
	var out []string
	for {
		select {
		case b := <-e.sub.SendCh():
			out = append(out, string(b))
		default:
			return out
		}
	}
}

// The copied .claude.json (mcpServers with a header value) and the credentials never reach a body, an event or the log;
// the email may be in the admin-only bodies, never in an event or the log.
func TestHandlersLeakNothing(t *testing.T) {
	e := newEnv(t, func(context.Context, string) ([]byte, error) { return []byte(fakeToken), nil })
	var bodies []string
	note := func(rec interface{ String() string }) { bodies = append(bodies, rec.String()) }

	id, rec := create(t, e, "claude")
	note(rec.Body)
	e.loginAs("claude", id, "u1")
	note(e.call("GET", "/api/accounts", "", nil).Body)
	note(e.call("PUT", "/api/accounts/selection", `{"provider":"claude","id":"`+id+`"}`, nil).Body)
	note(e.call("PUT", "/api/accounts/selection", `{"provider":"claude","id":"zzzzzzzz"}`, nil).Body)
	note(e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Body) // in use: the login session holds it
	e.tx.KillSession("login-claude-" + id)
	note(e.call("DELETE", "/api/accounts/claude/"+id, "", nil).Body)
	e.ses.failNew = true
	note(e.call("POST", "/api/accounts", `{"provider":"codex"}`, nil).Body)

	quiet := strings.Join(e.events(), "\n") + e.logs.String()
	all := strings.Join(bodies, "\n") + quiet
	assert.Contains(t, all, "u1@example.com", "the list did name the account")
	assert.Contains(t, e.logs.String(), "[accounts]", "the log was really captured")
	assert.NotContains(t, all, fakeHeader)
	assert.NotContains(t, all, fakeToken)
	assert.NotContains(t, quiet, "example.com")
}
