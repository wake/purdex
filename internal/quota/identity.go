package quota

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// Identity names an account. AccountID is already an AccountKey: the provider's own identifier never leaves ClaudeIdentity.
type Identity struct {
	AccountID, Label string
	hostScoped       bool // the id fell back to the host and directory: no account identifier was found
}

// IsHostScoped says the identity is the host-scoped fallback, not an account the provider named.
func IsHostScoped(id Identity) bool { return id.hostScoped }

// ClaudeIdentity says which account the Claude Code config directory is logged in as. The default directory's account lives in
// <home>/.claude.json, any other directory's in its own .claude.json; only the three oauthAccount fields are read. An unreadable
// or broken file is an error (the caller skips this round); a file without an account gives a host-scoped id that is not merged
// across hosts; no file at all is ErrNoLogin. The statusLine and the OAuth poller both name the account through this function. Errors say nothing of the file.
func ClaudeIdentity(home, configDir, hostID string) (Identity, error) {
	path := filepath.Join(configDir, ".claude.json")
	if configDir == filepath.Join(home, ".claude") {
		path = filepath.Join(home, ".claude.json")
	}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return Identity{}, ErrNoLogin
	}
	if err != nil {
		return Identity{}, errors.New("quota: cannot read the claude account file")
	}
	var f struct {
		OAuthAccount *struct {
			AccountUUID      string `json:"accountUuid"`
			OrganizationUUID string `json:"organizationUuid"`
			EmailAddress     string `json:"emailAddress"`
		} `json:"oauthAccount"`
	}
	if json.Unmarshal(b, &f) != nil {
		return Identity{}, errors.New("quota: cannot parse the claude account file")
	}
	if a := f.OAuthAccount; a != nil && a.AccountUUID != "" {
		return Identity{AccountID: AccountKey("claude", a.AccountUUID+"/"+a.OrganizationUUID), Label: a.EmailAddress}, nil
	}
	return Identity{AccountID: AccountKey("claude", "host:"+hostID+":"+configDir), hostScoped: true}, nil
}
