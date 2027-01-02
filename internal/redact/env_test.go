package redact

import (
	"strings"
	"testing"
)

// Every value here is made up. A failure names the variable only, never its value.
func TestSecretEnv(t *testing.T) {
	long := "/var/folders/ab/c1d2e3f4g5h6i7j8k9l0m1n2o3p4q5r6s7t8u9/T/"
	for _, c := range []struct {
		why    string
		secret bool
		// byValue: the value decides, so the name alone must not
		byValue bool
		kvs     []string
	}{
		{"a name that contains the word", true, false, []string{"GITEA_TOKEN=fake", "X_MCP_TOKEN_CODEX=fake", "X_SECRET=fake", "PGPASSWORD=fake",
			"MYSQL_PASSWD=fake", "GPG_PASSPHRASE=fake", "X_CREDENTIALS=fake", "XAPIKEY=fake", "SESSION_COOKIE=fake", "XBEARER=fake",
			"SSHPASS=fake", "SLACK_WEBHOOK_URL=fake", "npm_token=fake"}},
		{"a whole segment of the name", true, false, []string{"OPENAI_API_KEY=fake", "FAL_KEY=fake", "X_KEYS=fake", "X_PASS=fake",
			"MYSQL_PWD=fake", "GITHUB_PAT=fake", "NPM_CONFIG__AUTH=fake"}},
		{"the git configuration set", true, false, []string{"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=fake", "GIT_CONFIG_VALUE_0=fake",
			"GIT_CONFIG_PARAMETERS=fake"}},
		{"a URL with credentials", true, true, []string{"DATABASE_URL=postgres://u:fake@h/d", "HTTPS_PROXY=http://fake@h",
			"X_ENDPOINT=HTTPS://fake@h/p",
			"X_DSN_HASH=postgres://u:pa#ss@h/d", "X_DSN_QUESTION=postgres://u:pa?ss@h/d"}},
		{"a secret query parameter", true, true, []string{"DATABASE_URL=postgresql://h/d?user=u&password=fake", "X_URL=https://h/p?pwd=fake",
			"X_URL2=https://h/p?a=1&access_token=fake"}},
		{"an encoded or hyphenated parameter name", true, true, []string{"X_ENCODED=postgresql://h/d?user=u&pass%77ord=fake",
			"X_HYPHENATED_A=https://h/p?api-key=fake", "X_HYPHENATED_B=https://h/p?x-auth=fake"}},
		{"a name that does not decode", true, true, []string{"X_BROKEN_NEIGHBOUR=https://h/p?a%zz=1&password=fake",
			"X_BROKEN_ITSELF=https://h/p?password%zz=fake"}},
		{"a known token format", true, true, []string{"PLAIN=sk-fake00000000", "PLAIN_HEADER=Bearer fake", "PLAIN_GH=ghp_fake00000000",
			"PLAIN_SLACK=xoxb-fake0000", "PLAIN_AWS=AKIAFAKE000000000000", "PLAIN_PDX=pdxd_fake"}},
		{"not a secret", false, false, []string{"PATH=/bin:/usr/bin", "HOME=/Users/u", "PWD=/tmp", "OLDPWD=/tmp", "SSH_AUTH_SOCK=/tmp/agent.1",
			"GIT_AUTHOR_NAME=t", "GIT_ASKPASS=/bin/true", "GIT_CONFIG_GLOBAL=/dev/null", "GOFLAGS=-mod=mod", "TMPDIR=" + long,
			"KEYTIMEOUT=1", "X_URL=https://h/p?page=2&q=a", "X_MIRROR=https://h/@scope/pkg", "X_REPO=ssh://git@h/r", "EMPTY="}},
		{"an @ outside the authority", false, false, []string{"X_PORT_QUERY=https://example.test:443?email=user@example.org",
			"X_PATH_AT=https://h:443/u:p@x", "X_REDIS_QUERY=redis://h:6379?note=a@b", "X_FRAGMENT=https://h/p?q=1#a&password=b"}},
	} {
		for _, kv := range c.kvs {
			name, _, _ := strings.Cut(kv, "=")
			if c.byValue && SecretEnv(name+"=x") {
				t.Errorf("%s: %s: the name alone is a secret, so the value is not tested", c.why, name)
			}
			if SecretEnv(kv) != c.secret {
				t.Errorf("%s: %s: secret = %v, want %v", c.why, name, !c.secret, c.secret)
			}
		}
	}
}
