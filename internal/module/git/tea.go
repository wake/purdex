package git

import (
	"strings"
	"sync"
	"time"
)

// teaRunner starts the tea CLI, Gitea's; bin is the executable (empty: PATH, then probe), probe a field for tests.
type teaRunner struct {
	bin   string
	probe []string
	now   func() time.Time

	mu         sync.Mutex // the login list: one read at a time, kept for teaLoginTTL
	logins     []knownLogin
	loginsTill time.Time
}

// teaEnv is gh's clean environment without tea's own variables: it would take a login from them.
func teaEnv() []string {
	var env []string
	for _, kv := range ghEnv() {
		if !strings.HasPrefix(kv, "GITEA_") {
			env = append(env, kv)
		}
	}
	return env
}
