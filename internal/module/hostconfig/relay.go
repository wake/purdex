package hostconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/wake/purdex/internal/team"
)

// KeyRelay is the host_config row of the relay switches (lead-team-relay
// spec §8.7 (a)): per host, read by the team module when a session asks to
// self-relay. The three switches are retired (auto relay retirement, 2026-12-27):
// they always read and store false. The same
// row holds the three relay prompt bodies (spec §8.8, U21 (a)).
const KeyRelay = "relay"

// RelaySwitchesKey is the service-registry key under which Init publishes
// the module as a RelaySwitchReader for the team module.
const RelaySwitchesKey = "hostconfig.relay-switches"

// RelayPromptsKey is the registry key of the module as a RelayPromptReader
// (GET /api/relay/prompts, spec §8.8).
const RelayPromptsKey = "hostconfig.relay-prompts"

// RelaySwitches is the stored shape and the GET field `relay.items`: the three retired
// switches (always false), and the prompt bodies, where "" is unset (the built-in
// default). The bodies are omitempty, so a row without them serializes as
// it did before P9a.
type RelaySwitches struct {
	SelfSolo bool `json:"self_solo"` // a session that is neither lead nor member
	SelfLead bool `json:"self_lead"` // a lead
	// MemberAuto: the automatic relay help for a member on this host (idle-compaction hold, lead notices, 70% ask; spec
	// 2026-10-24 member-relay-switch). Retired. It is serialized only while false (MarshalJSON), so an old Mac App that
	// does not know the key never sees it on a default row. Retired: always false.
	MemberAuto bool `json:"-"`
	// SpawnResourceCheck: a spawn in the warning or danger zone opens a spawn_resources card (RT-5a). Off by default (and left
	// out of the stored row while off): the Mac App has to show the card first; the lead turns it on.
	SpawnResourceCheck bool   `json:"spawn_resource_check,omitempty"`
	PromptWrite        string `json:"prompt_write,omitempty"`
	PromptFix          string `json:"prompt_fix,omitempty"`
	PromptSeed         string `json:"prompt_seed,omitempty"`
}

// DefaultRelaySwitches is what a host that never wrote the row reads as.
var DefaultRelaySwitches = RelaySwitches{}

// MarshalJSON writes member_auto only while it is false; every other field serializes exactly as before.
func (r RelaySwitches) MarshalJSON() ([]byte, error) {
	type plain RelaySwitches
	if r.MemberAuto {
		return json.Marshal(plain(r))
	}
	return json.Marshal(struct {
		plain
		MemberAuto bool `json:"member_auto"`
	}{plain(r), false})
}

// relaySwitchesJSON is DefaultRelaySwitches as the GET answers it for a
// never-written key (emptyFor).
const relaySwitchesJSON = `{"self_solo":false,"self_lead":false,"member_auto":false}`

// RelaySwitchReader is what the team module type-asserts on the registry value.
type RelaySwitchReader interface {
	RelaySwitches() (RelaySwitches, error)
}

// RelayPromptReader is what the team module type-asserts for the prompts:
// the stored bodies, "" for each one unset.
type RelayPromptReader interface {
	RelayPrompts() (team.RelayPromptBodies, error)
}

// relayFields splits a relay object into its raw fields. Anything but an
// object of the five known keys is an error: a misspelt switch must not
// save as "left out = on" (fail-open).
func relayFields(raw json.RawMessage) (map[string]json.RawMessage, error) {
	var fields map[string]json.RawMessage
	if firstByte(raw) != '{' || json.Unmarshal(raw, &fields) != nil {
		return nil, errors.New("items must be a JSON object")
	}
	for k := range fields {
		switch k {
		case "self_solo", "self_lead", "member_auto", "spawn_resource_check", "prompt_write", "prompt_fix", "prompt_seed":
		default:
			return nil, errors.New("unknown relay field " + k + "; only self_solo, self_lead, member_auto, spawn_resource_check, prompt_write, prompt_fix and prompt_seed")
		}
	}
	return fields, nil
}

// relaySwitchesOf validates the switches and returns the stored shape. self_solo, self_lead and member_auto are
// retired: their keys stay (an older App still sends and reads them) and are still type-checked, but the value is
// always false. spawn_resource_check is live. Field by field so that an explicit null is seen: a *bool would read
// `{"self_solo":null}` as "left out".
func relaySwitchesOf(fields map[string]json.RawMessage) (RelaySwitches, error) {
	out := DefaultRelaySwitches
	for _, f := range []struct {
		key string
		dst *bool
	}{{"self_solo", new(bool)}, {"self_lead", new(bool)}, {"spawn_resource_check", &out.SpawnResourceCheck}, {"member_auto", new(bool)}} {
		v, present := fields[f.key]
		if !present {
			continue
		}
		var b bool
		if bytes.Equal(bytes.TrimSpace(v), []byte("null")) || json.Unmarshal(v, &b) != nil {
			return RelaySwitches{}, errors.New("self_solo, self_lead, member_auto and spawn_resource_check must be booleans")
		}
		*f.dst = b
	}
	return out, nil
}

// relayPromptField is one prompt body's key and where its value lands.
type relayPromptField struct {
	key string
	dst *string
}

// relayPromptFields lists the three bodies of p, in the order they are read.
func relayPromptFields(p *team.RelayPromptBodies) []relayPromptField {
	return []relayPromptField{{"prompt_write", &p.Write}, {"prompt_fix", &p.Fix}, {"prompt_seed", &p.Seed}}
}

// relayPromptOf reads one body: a string (null refused), checked for UTF-8
// on the field's raw bytes before decoding — encoding/json turns an invalid
// byte into U+FFFD, which a check of the decoded string can never see.
// Empty or whitespace only is "" (the default, U21 (a)); any other text must
// pass team.ValidateRelayPromptBody and is kept as written.
func relayPromptOf(key string, v json.RawMessage) (string, error) {
	if !utf8.Valid(v) {
		return "", fmt.Errorf("%s: %w", key, team.ErrRelayPromptNotUTF8)
	}
	var s string
	if bytes.Equal(bytes.TrimSpace(v), []byte("null")) || json.Unmarshal(v, &s) != nil {
		return "", errors.New(key + " must be a string")
	}
	if strings.TrimSpace(s) == "" {
		return "", nil
	}
	if err := team.ValidateRelayPromptBody(s); err != nil {
		return "", fmt.Errorf("%s: %w", key, err)
	}
	return s, nil
}

// relayPromptsOf reads the three bodies with relayPromptOf; the first that
// fails is the error. A field left out is "".
func relayPromptsOf(fields map[string]json.RawMessage) (team.RelayPromptBodies, error) {
	var out team.RelayPromptBodies
	for _, f := range relayPromptFields(&out) {
		v, present := fields[f.key]
		if !present {
			continue
		}
		s, err := relayPromptOf(f.key, v)
		if err != nil {
			return team.RelayPromptBodies{}, err
		}
		*f.dst = s
	}
	return out, nil
}

// normalizeRelay validates a PUT body: a JSON object of the two switches and
// the three prompt bodies, each optional. Anything else is a validation
// error.
func normalizeRelay(raw json.RawMessage) (RelaySwitches, error) {
	fields, err := relayFields(raw)
	if err != nil {
		return RelaySwitches{}, err
	}
	out, err := relaySwitchesOf(fields)
	if err != nil {
		return RelaySwitches{}, err
	}
	p, err := relayPromptsOf(fields)
	if err != nil {
		return RelaySwitches{}, err
	}
	out.PromptWrite, out.PromptFix, out.PromptSeed = p.Write, p.Fix, p.Seed
	return out, nil
}

// readRelay is normalizeRelay's lenient twin (the GET's view). The switches
// fail closed, as RelaySwitches() reads them: a value whose fields or
// switches do not read is invalid and answers both off — never the defaults,
// since the team module refuses self relay on it. A body relayPromptOf
// refuses is dropped on its own (it reads as "", the default); the switches
// and the other bodies are kept.
func readRelay(raw json.RawMessage) readout {
	fields, err := relayFields(raw)
	if err != nil {
		return readout{items: RelaySwitches{}, invalid: err}
	}
	out, err := relaySwitchesOf(fields)
	if err != nil {
		return readout{items: RelaySwitches{}, invalid: err}
	}
	var r readout
	var p team.RelayPromptBodies
	for _, f := range relayPromptFields(&p) {
		v, present := fields[f.key]
		if !present {
			continue
		}
		s, err := relayPromptOf(f.key, v)
		if err != nil {
			r.drop(err.Error())
			continue
		}
		*f.dst = s
	}
	out.PromptWrite, out.PromptFix, out.PromptSeed = p.Write, p.Fix, p.Seed
	r.items = out
	return r
}

// RelaySwitches reads the stored switches, defaults for a never-written
// key; the prompt fields of its answer are always "". A stored value whose
// switches no longer decode is an error, not a silent "on": the team module
// then refuses self relay with 503 rather than relaying against a switch it
// could not read. The bodies are not decoded here: a bad one must not turn
// self relay into a 503 (RelayPrompts reports it).
func (m *Module) RelaySwitches() (RelaySwitches, error) {
	e, err := m.store.Get(KeyRelay)
	if err != nil {
		return RelaySwitches{}, err
	}
	if e.Value == nil {
		return DefaultRelaySwitches, nil
	}
	fields, err := relayFields(e.Value)
	if err != nil {
		return RelaySwitches{}, err
	}
	return relaySwitchesOf(fields)
}

// RelayPrompts reads the stored prompt bodies ("" = unset); a stored body
// that no longer validates is an error. It reads the store on every call:
// an edit applies from the next relay (spec §8.8).
func (m *Module) RelayPrompts() (team.RelayPromptBodies, error) {
	e, err := m.store.Get(KeyRelay)
	if err != nil || e.Value == nil {
		return team.RelayPromptBodies{}, err
	}
	fields, err := relayFields(e.Value)
	if err != nil {
		return team.RelayPromptBodies{}, err
	}
	return relayPromptsOf(fields)
}
