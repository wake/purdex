package conversation

import (
	"context"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/cxnorm"
	"github.com/wake/purdex/internal/module/agent"
)

// CodexSource is what the Codex provider needs of the agent module.
type CodexSource interface {
	ConfirmedOwnersOf(ctx context.Context, agentType, sessionID string) ([]agent.PaneOwner, error)
	LightStatusOf(agentType, sessionID, frameID string) (string, bool)
	LightGeneration() uint64
}

// codex is the read-only provider of the Codex conversations whose rollouts live under home.
func (m *Module) codex(src CodexSource, home string) provider {
	r := &convfeed.RolloutResolver{Home: home, Owners: ownerAdapter{func(ctx context.Context, sid string) ([]agent.PaneOwner, error) {
		return src.ConfirmedOwnersOf(ctx, "codex", sid)
	}}}
	cache := convfeed.NewCache(convfeed.CacheOptions{New: func(sid string) convfeed.Normalizer {
		return cxnorm.New(cxnorm.Options{SessionID: sid})
	}})
	return provider{name: "codex", cache: cache, resolve: r.Resolve, capabilities: codexCapabilities, light: codexLight{src}, readOnly: true}
}

// codexCapabilities declares what a rollout gives; a new table on every call, its reasons map is not shared.
func codexCapabilities(string, string, bool) *convmodel.Capabilities {
	c := convmodel.TranscriptCapabilities()
	c.Source, c.Usage = "rollout", "full"
	delete(c.Reasons, "usage")
	c.Reasons["send_now"] = "not_wired"
	return &c
}

// codexLight is the cheap light (and its generation) of a Codex frame.
type codexLight struct{ CodexSource }

func (l codexLight) LightStatus(sessionID, frameID string) (string, bool) {
	return l.LightStatusOf("codex", sessionID, frameID)
}
