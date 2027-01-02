package git

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/url"
	"strings"
	"time"
)

const (
	teaLoginTTL     = 60 * time.Second
	teaLoginTimeout = 5 * time.Second
)

// teaLogin is one login of tea as far as this module needs it: what to name to `--login`, and the server it talks to
// ("https://host[:port][/path]", no trailing slash). url is the same address as tea has it.
type teaLogin struct{ name, base, url string }

// knownLogin is a login with what an origin is compared against.
type knownLogin struct {
	teaLogin
	host, port, sshHost string
	def, sub            bool // tea's default; the server is under a path
}

// login picks the login for a non-GitHub origin; false when none matches, or when those that do are of different servers.
func (t *teaRunner) login(_ context.Context, ri remoteInfo) (teaLogin, bool) {
	var best knownLogin
	for _, l := range t.knownLogins() {
		var match bool
		if ri.scheme == "https" {
			port := ri.port
			if port == "" {
				port = "443"
			}
			match = ri.host == l.host && port == l.port && !l.sub // an origin under a path has a third segment, which parseRemote refuses
		} else { // ssh's port is never the web one
			match = ri.host == l.host || ri.host == l.sshHost
		}
		switch {
		case !match:
		case best.base != "" && best.base != l.base:
			return teaLogin{}, false
		case best.base == "" || (l.def && !best.def):
			best = l
		}
	}
	return best.teaLogin, best.base != ""
}

// knownLogins is `tea logins ls`, read by one caller at a time and kept for teaLoginTTL, a failed read (no logins) too. It
// reaches no server, so it takes no slot, no allowance, and runs during a pause.
func (t *teaRunner) knownLogins() []knownLogin {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.now().Before(t.loginsTill) {
		return t.logins
	}
	t.logins = t.readLogins()
	t.loginsTill = t.now().Add(teaLoginTTL)
	return t.logins
}

func (t *teaRunner) readLogins() []knownLogin {
	exe, err := lookCLI("tea", t.bin, t.probe)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), teaLoginTimeout) // not the caller's: the answer is everyone's
	defer cancel()
	out, _, err := execCapped(ctx, "tea.logins", exe, "/", teaEnv(), []string{"logins", "ls", "--output", "json"}, 0)
	if errors.Is(err, errNoExe) {
		return nil
	}
	var rows []struct {
		Name    string          `json:"name"`
		URL     string          `json:"url"`
		SSHHost string          `json:"ssh_host"`
		Default json.RawMessage `json:"default"`
	}
	if err != nil || json.Unmarshal(out, &rows) != nil {
		log.Printf("[tea] logins: %v", errProviderFailed)
		return nil
	}
	var list []knownLogin
	for _, r := range rows {
		u, err := url.Parse(r.URL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || r.Name == "" {
			continue
		}
		l := knownLogin{host: strings.ToLower(u.Hostname()), port: u.Port(), sshHost: strings.ToLower(r.SSHHost),
			def: strings.Trim(string(r.Default), `"`) == "true"} // tea prints every cell of a table as a string
		if l.port == "" {
			l.port = "443"
		}
		if h, _, err := net.SplitHostPort(l.sshHost); err == nil {
			l.sshHost = h
		}
		path := strings.TrimRight(u.EscapedPath(), "/")
		l.sub = path != ""
		l.teaLogin = teaLogin{name: r.Name, url: strings.TrimRight(r.URL, "/"), base: "https://" + strings.TrimSuffix(strings.ToLower(u.Host), ":443") + path}
		list = append(list, l)
	}
	return list
}
