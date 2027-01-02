package config

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	nexconfig "lab.protype.tw/wake/nexen/config"
	"lab.protype.tw/wake/nexen/sandbox"
)

// NexConfig holds the [nex] section: whether the embedded Nexen module is
// enabled, and the pdx-side settings it needs (repo/service containment
// roots, binaries, PATH additions, sandbox profile ceiling/default, and
// timeouts). See spec §4.2 layer 1 for the validation this feeds.
type NexConfig struct {
	Enabled      bool              `toml:"enabled"       json:"enabled"`
	RepoRoots    []string          `toml:"repo_roots"    json:"repo_roots"`
	ServiceRoots []string          `toml:"service_roots" json:"service_roots"`
	ClaudeBin    string            `toml:"claude_bin,omitempty" json:"claude_bin"`
	PathPrepend  []string          `toml:"path_prepend"  json:"path_prepend"`
	Sandbox      NexSandboxConfig  `toml:"sandbox"       json:"sandbox"`
	Timeouts     NexTimeoutsConfig `toml:"timeouts,omitempty" json:"timeouts"`
	Peer         NexPeerConfig     `toml:"peer"          json:"peer"`
}

// NexPeerConfig is the [nex.peer] section: Nexen's peer mailbox (peer
// mailbox spec §6), mapped onto nexconfig.PeerConfig by buildOptions.
//
// Unlike Nexen's own default, pdx turns the mailbox ON by default (U4); the
// SPA settings page can switch it off. MaxPending 0 and an empty template
// mean "Nexen's default" (32, and Nexen's built-in wording). The templates
// are not edited in the UI, but the SPA PUTs them back untouched.
//
// Delivery is how a peer message reaches a worker: "native" (Claude Code's own
// inbox), "prompt" (wrapped in the prompt) or "" (Nexen's default). The SPA
// does not send it, and a PUT without it keeps the current one.
type NexPeerConfig struct {
	Enabled      bool   `toml:"enabled"       json:"enabled"`
	MaxPending   int    `toml:"max_pending,omitzero" json:"max_pending"`
	WakeTemplate string `toml:"wake_template,omitempty" json:"wake_template"`
	ReplyLine    string `toml:"reply_line,omitempty" json:"reply_line"`
	Delivery     string `toml:"delivery,omitempty" json:"delivery"`
}

// NexSandboxConfig names the sandbox profile ceiling (MaxProfile) and the
// profile used when a caller does not request one (DefaultProfile). Both
// are names from nexen's built-in profile table (see sandbox.ValidName);
// empty means "no preference" and is left to Nexen's own fail-closed
// default rather than validated here.
type NexSandboxConfig struct {
	MaxProfile     string `toml:"max_profile"     json:"max_profile"`
	DefaultProfile string `toml:"default_profile" json:"default_profile"`
	// ExtraProfiles lists the opt-in profiles outside the clamp order a request may ask for (nexen sandbox.Policy.ExtraProfiles; the
	// only legal element today is "confined"). Empty by default, so omitempty is safe: an absent key reads back as empty.
	ExtraProfiles []string `toml:"extra_profiles,omitempty" json:"extra_profiles"`
}

// NexTimeoutsConfig holds Nexen turn/lease timeouts as duration strings
// (e.g. "5m"). Empty means "use Nexen's own default"; a non-empty value
// must parse with time.ParseDuration.
type NexTimeoutsConfig struct {
	LeaseTTL  string `toml:"lease_ttl,omitempty" json:"lease_ttl"`
	Interrupt string `toml:"interrupt,omitempty" json:"interrupt"`
	Turn      string `toml:"turn,omitempty" json:"turn"`
}

// DefaultNexConfig returns the zero-config-friendly nex defaults: disabled,
// a conservative PATH prepend list, and the "trusted" sandbox profile for
// both the ceiling and the default. Timeouts are left empty (Nexen's own
// defaults apply). The peer mailbox is on (U4) with Nexen's own cap and
// wording.
func DefaultNexConfig() NexConfig {
	return NexConfig{
		Enabled:     false,
		PathPrepend: []string{"~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"},
		Sandbox: NexSandboxConfig{
			MaxProfile:     "trusted",
			DefaultProfile: "trusted",
		},
		Peer: NexPeerConfig{Enabled: true},
	}
}

// Validate checks the pdx-side layer of nex config (spec §4.2 layer 1).
// Every error names the offending key. It does not touch the filesystem —
// paths are checked for shape (absolute after "~" expansion), not
// existence.
//
// home == "" means the caller could not resolve the user's home directory
// (os.UserHomeDir failed — a launchd/Finder-started process without HOME).
// A "~" entry then cannot be expanded: when the section is not Enabled the
// shape check for that entry is skipped (the default path_prepend contains
// "~/.local/bin", and a host that never opted into nex must not fail every
// pdx subcommand over it); when Enabled it is an error naming HOME rather
// than a misleading "must be an absolute path". Entries that are relative
// without a leading "~" are rejected either way.
func (n *NexConfig) Validate(home string) error {
	if n.Enabled && len(n.RepoRoots)+len(n.ServiceRoots) == 0 {
		return fmt.Errorf("nex.repo_roots / nex.service_roots: at least one root required when nex.enabled")
	}

	// nexen refuses an opt-in profile as the ceiling or the default (it belongs in extra_profiles); say so on PUT instead of
	// persisting a section the next boot cannot assemble.
	for _, f := range []struct{ key, value string }{
		{"max_profile", n.Sandbox.MaxProfile},
		{"default_profile", n.Sandbox.DefaultProfile},
	} {
		if sandbox.IsExtraProfile(f.value) {
			return fmt.Errorf("nex.sandbox.%s: %q is an opt-in profile outside the clamp order; list it in nex.sandbox.extra_profiles instead", f.key, f.value)
		}
	}
	if n.Sandbox.MaxProfile != "" && !sandbox.ValidName(n.Sandbox.MaxProfile) {
		return fmt.Errorf("nex.sandbox.max_profile: unknown profile %q", n.Sandbox.MaxProfile)
	}
	if n.Sandbox.DefaultProfile != "" && !sandbox.ValidName(n.Sandbox.DefaultProfile) {
		return fmt.Errorf("nex.sandbox.default_profile: unknown profile %q", n.Sandbox.DefaultProfile)
	}

	// nexen decides which opt-in profiles exist in this build (sandbox.IsExtraProfile), so a bad name is a 400 on PUT and not a
	// start-up failure of the next boot.
	for i, e := range n.Sandbox.ExtraProfiles {
		if !sandbox.IsExtraProfile(e) {
			return fmt.Errorf("nex.sandbox.extra_profiles[%d]: %q is not a known opt-in profile", i, e)
		}
	}

	if n.ClaudeBin != "" {
		if err := n.checkAbs("nex.claude_bin", n.ClaudeBin, home); err != nil {
			return err
		}
	}
	for i, p := range n.PathPrepend {
		if err := n.checkAbs(fmt.Sprintf("nex.path_prepend[%d]", i), p, home); err != nil {
			return err
		}
	}
	for i, r := range n.RepoRoots {
		if err := n.checkAbs(fmt.Sprintf("nex.repo_roots[%d]", i), r, home); err != nil {
			return err
		}
	}
	for i, r := range n.ServiceRoots {
		if err := n.checkAbs(fmt.Sprintf("nex.service_roots[%d]", i), r, home); err != nil {
			return err
		}
	}

	if n.Timeouts.LeaseTTL != "" {
		if _, err := time.ParseDuration(n.Timeouts.LeaseTTL); err != nil {
			return fmt.Errorf("nex.timeouts.lease_ttl: %w", err)
		}
	}
	if n.Timeouts.Interrupt != "" {
		if _, err := time.ParseDuration(n.Timeouts.Interrupt); err != nil {
			return fmt.Errorf("nex.timeouts.interrupt: %w", err)
		}
	}
	if n.Timeouts.Turn != "" {
		if _, err := time.ParseDuration(n.Timeouts.Turn); err != nil {
			return fmt.Errorf("nex.timeouts.turn: %w", err)
		}
	}

	return n.Peer.validate()
}

// validate checks [nex.peer] with Nexen's own parsers — the same ones
// nexconfig.PeerConfig.Build runs at Assemble — whether or not nex or the
// mailbox is enabled: a template Nexen would refuse must be rejected when
// it is loaded or PUT, not at the next restart, where it would keep the nex
// module from starting. An empty template is Nexen's default and valid.
func (p NexPeerConfig) validate() error {
	if p.MaxPending < 0 {
		return fmt.Errorf("nex.peer.max_pending: must not be negative (got %d)", p.MaxPending)
	}
	if p.WakeTemplate != "" {
		if _, err := nexconfig.ParseWakeTemplate(p.WakeTemplate); err != nil {
			return fmt.Errorf("nex.peer.wake_template: %w", err)
		}
	}
	if p.ReplyLine != "" {
		if _, err := nexconfig.ParseReplyLine(p.ReplyLine); err != nil {
			return fmt.Errorf("nex.peer.reply_line: %w", err)
		}
	}
	return nil
}

// ValidateDelivery refuses a delivery Nexen does not know. It is for a PUT and
// not part of Validate: Load runs that one, and its error would keep the daemon
// and every pdx subcommand from starting. From a hand-edited file the value
// goes on to Nexen, whose refusal costs the engine only.
func (p NexPeerConfig) ValidateDelivery() error {
	switch p.Delivery {
	case "", nexconfig.PeerDeliveryPrompt, nexconfig.PeerDeliveryNative:
		return nil
	}
	return fmt.Errorf("nex.peer.delivery: must be %q, %q or empty (got %q)", nexconfig.PeerDeliveryPrompt, nexconfig.PeerDeliveryNative, p.Delivery)
}

// checkAbs is Validate's per-entry shape check: p must be absolute after
// "~" expansion against home. See Validate for the home == "" rule.
func (n *NexConfig) checkAbs(key, p, home string) error {
	if home == "" && hasTilde(p) {
		if !n.Enabled {
			return nil
		}
		return fmt.Errorf("%s: HOME is not set, cannot expand %q", key, p)
	}
	if !filepath.IsAbs(expandTildeHome(p, home)) {
		return fmt.Errorf("%s: must be an absolute path (got %q)", key, p)
	}
	return nil
}

// hasTilde reports whether p is "~" or begins with "~/" — the two shapes
// expandTildeHome expands.
func hasTilde(p string) bool {
	return p == "~" || strings.HasPrefix(p, "~/")
}

// Expanded returns a copy of n with "~" expanded to home and every path
// (RepoRoots, ServiceRoots, PathPrepend, ClaudeBin) cleaned via
// filepath.Clean. The receiver's slices are never mutated — every slice
// field is copied into a fresh backing array.
func (n NexConfig) Expanded(home string) NexConfig {
	out := n
	out.RepoRoots = expandTildeAll(n.RepoRoots, home)
	out.ServiceRoots = expandTildeAll(n.ServiceRoots, home)
	out.PathPrepend = expandTildeAll(n.PathPrepend, home)
	out.ClaudeBin = expandTildeClean(n.ClaudeBin, home)
	return out
}

// expandTildeHome expands a leading "~" or "~/..." in p to home, without
// cleaning the result. It is the shape check Validate uses (existence is
// never checked).
func expandTildeHome(p, home string) string {
	if p == "~" {
		return home
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(home, p[2:])
	}
	return p
}

// expandTildeClean expands "~" via expandTildeHome and cleans the result.
// An empty string is returned unchanged.
func expandTildeClean(p, home string) string {
	if p == "" {
		return p
	}
	return filepath.Clean(expandTildeHome(p, home))
}

// expandTildeAll applies expandTildeClean to every element of list into a
// freshly allocated slice, preserving nil for a nil input.
func expandTildeAll(list []string, home string) []string {
	if list == nil {
		return nil
	}
	out := make([]string, len(list))
	for i, p := range list {
		out[i] = expandTildeClean(p, home)
	}
	return out
}

// Equal reports whether n and o describe the same [nex] section. Lists are
// compared element-wise with nil and empty treated as equal, because the
// same section decodes to nil from a TOML that omits a key and to [] from a
// JSON PUT — raw reflect.DeepEqual would call those different.
func (n NexConfig) Equal(o NexConfig) bool {
	return n.Enabled == o.Enabled &&
		slices.Equal(n.RepoRoots, o.RepoRoots) &&
		slices.Equal(n.ServiceRoots, o.ServiceRoots) &&
		slices.Equal(n.PathPrepend, o.PathPrepend) &&
		n.ClaudeBin == o.ClaudeBin &&
		n.Sandbox.MaxProfile == o.Sandbox.MaxProfile &&
		n.Sandbox.DefaultProfile == o.Sandbox.DefaultProfile &&
		slices.Equal(n.Sandbox.ExtraProfiles, o.Sandbox.ExtraProfiles) &&
		n.Timeouts == o.Timeouts &&
		n.Peer == o.Peer
}
