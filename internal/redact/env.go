package redact

import (
	"regexp"
	"strings"
)

var (
	// A name says its value is a secret when it contains one of these words, or has a short one as a whole `_` segment.
	// namesSecret is not used here: as a substring `auth` would also hit GIT_AUTHOR_NAME.
	secretEnvName = regexp.MustCompile(`(?i)TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY|COOKIE|BEARER|SSHPASS|WEBHOOK|(^|_)(KEYS?|PASS|PWD|PAT|AUTH)(_|$)`)
	// git's configuration by environment: a value may be an http.extraHeader, and git fails on a partial set, so all of it goes
	gitConfigEnv = regexp.MustCompile(`(?i)^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$`)
	// http(s)://…@host: a token is often given as the user alone
	httpUserinfo = regexp.MustCompile(`(?i)\bhttps?://[^/\s?#]*@`)
	queryName    = regexp.MustCompile(`[?&]([^=&#\s]+)=`)
)

// SecretEnv says whether the environment entry NAME=value looks like a secret: by its name, or by a URL with credentials or a
// known token format in its value. The long-run rule of String is left out: it would hit paths such as macOS's TMPDIR.
func SecretEnv(kv string) bool {
	name, value, _ := strings.Cut(kv, "=")
	// PWD is the current directory and SSH_AUTH_SOCK a socket path (private modules are fetched through it)
	if name != "PWD" && name != "SSH_AUTH_SOCK" && secretEnvName.MatchString(name) || gitConfigEnv.MatchString(name) {
		return true
	}
	if urlPassword.MatchString(value) || httpUserinfo.MatchString(value) {
		return true
	}
	if strings.Contains(value, "://") {
		for _, q := range queryName.FindAllStringSubmatch(value, -1) {
			if secretEnvName.MatchString(q[1]) {
				return true
			}
		}
	}
	for _, re := range prefixed {
		if re.MatchString(value) {
			return true
		}
	}
	return false
}
