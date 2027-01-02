package redact

import (
	"net/url"
	"regexp"
	"strings"
)

var (
	// A name says its value is a secret when it contains one of these words, or has a short one as a whole `_` segment.
	// namesSecret is not used here: as a substring `auth` would also hit GIT_AUTHOR_NAME.
	secretEnvName = regexp.MustCompile(`(?i)TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY|COOKIE|BEARER|SSHPASS|WEBHOOK|(^|_)(KEYS?|PASS|PWD|PAT|AUTH)(_|$)`)
	// git's configuration by environment: a value may be an http.extraHeader, and git fails on a partial set, so all of it goes
	gitConfigEnv = regexp.MustCompile(`(?i)^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$`)
	// http(s)://…@host needs no password, as a token is often given as the user alone
	httpUserinfo = regexp.MustCompile(`(?i)\bhttps?://[^/\s?#]*@`)
	// user:password@ of any scheme (ssh://git@host is no secret). The password may hold a ? or # that was not encoded, as real
	// configurations have it, so the search goes past them; portThenRest tells host:443?a=x@y apart.
	// A password of digits only before a ? or # reads as a port and is missed.
	userPassword = regexp.MustCompile(`(?i)[a-z][a-z0-9+.-]*://[^/\s:@]*:([^/\s@]+)@`)
	portThenRest = regexp.MustCompile(`^[0-9]+[?#]`)
	urlQuery     = regexp.MustCompile(`://[^\s?#]*\?([^\s#]*)`)
)

// SecretEnv says whether the environment entry NAME=value looks like a secret: by its name, or by a URL with credentials or a
// known token format in its value. The long-run rule of String is left out: it would hit paths such as macOS's TMPDIR.
func SecretEnv(kv string) bool {
	name, value, _ := strings.Cut(kv, "=")
	// PWD is the current directory and SSH_AUTH_SOCK a socket path (private modules are fetched through it)
	if name != "PWD" && name != "SSH_AUTH_SOCK" && secretEnvName.MatchString(name) || gitConfigEnv.MatchString(name) {
		return true
	}
	if httpUserinfo.MatchString(value) || hasURLPassword(value) || secretQuery(value) {
		return true
	}
	for _, re := range prefixed {
		if re.MatchString(value) {
			return true
		}
	}
	return false
}

func hasURLPassword(value string) bool {
	for _, m := range userPassword.FindAllStringSubmatch(value, -1) {
		if !portThenRest.MatchString(m[1]) {
			return true
		}
	}
	return false
}

// secretQuery says whether a URL in value has a query parameter whose name says it is a secret. The name is decoded first (a
// name that does not decode is read as it stands), and `-` parts it as `_` does.
func secretQuery(value string) bool {
	for _, m := range urlQuery.FindAllStringSubmatch(value, -1) {
		// `?` splits too: in a list of URLs the first one's query reaches the next one's
		for _, param := range strings.FieldsFunc(m[1], func(r rune) bool { return r == '&' || r == '?' }) {
			name, _, ok := strings.Cut(param, "=")
			if decoded, err := url.QueryUnescape(name); err == nil {
				name = decoded
			}
			if ok && secretEnvName.MatchString(strings.ReplaceAll(name, "-", "_")) {
				return true
			}
		}
	}
	return false
}
