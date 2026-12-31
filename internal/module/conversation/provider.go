package conversation

import (
	"context"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/team"
)

// provider is what one agent's read routes need.
type provider struct {
	name         string
	cache        *convfeed.Cache
	resolve      func(ctx context.Context, sessionID string) (convfeed.Source, error)
	capabilities func(sessionID, backend string, live bool) *convmodel.Capabilities
	light        LightSource // the cheap light lookup; nil: only the periodic re-resolve
	readOnly     bool        // takes none of Claude Code's own state
}

// claude is built on every call: the fields it reads are set after New (tests swap them later still).
func (m *Module) claude() provider {
	return provider{name: "claude", cache: m.cache, resolve: m.resolver.Resolve, capabilities: m.capabilitiesFor, light: m.light}
}

func (m *Module) provider(name string) (provider, bool) {
	if name == "claude" {
		return m.claude(), true
	}
	p, ok := m.others[name]
	return p, ok
}

// Everything below is state Claude Code keeps by session id (or daemon-wide) without naming a provider, so a readOnly
// provider must not reach it. These are the only readOnly checks: callers go through them.

// ledger is the stage ledger a provider reads; a readOnly one gets an empty ledger.
func (m *Module) ledger(p provider) *stageLedger {
	if p.readOnly {
		return &stageLedger{}
	}
	return &m.stages
}

// keepsStages says whether a connection is told stages outside the snapshot: a readOnly one never is.
func (m *Module) keepsStages(p provider) bool { return !p.readOnly }

func (m *Module) observe(p provider, sid string, entry *convfeed.Entry) {
	if !p.readOnly {
		m.observeStages(sid, entry)
	}
}

// echoEntry is the entry client_msg_ids are paired in; nil (nothing is paired) for a readOnly provider.
func (m *Module) echoEntry(p provider, entry *convfeed.Entry) *convfeed.Entry {
	if p.readOnly {
		return nil
	}
	return entry
}

func (m *Module) predecessorFor(p provider, sid string) *predecessorJSON {
	if p.readOnly {
		return nil
	}
	return m.predecessorOf(sid)
}

// applyModState applies what the Purdex mod reported: an interrupt and the background work.
func (m *Module) applyModState(p provider, entry *convfeed.Entry, sid string) {
	if p.readOnly {
		return
	}
	m.applyAbort(entry, sid)
	m.applyBackground(entry, sid)
}

func (m *Module) workerLight(ctx context.Context, p provider, src convfeed.Source, have bool, sid string) (string, time.Time, execLightState) {
	if p.readOnly {
		return "", time.Time{}, execLightSkip
	}
	return m.cheapExecLight(ctx, src, have, sid)
}

// joinApprovals makes the connection a remote responder for the session and returns its open approvals. HoldResponder
// is daemon-wide: a readOnly stream that held it would make Claude Code's terminal-only approvals look answerable.
func (m *Module) joinApprovals(p provider, c *wsConn) ([]team.Approval, error) {
	if p.readOnly {
		return nil, nil
	}
	c.addCleanup(m.feed.HoldResponder())
	open, cancel, err := m.feed.SubscribeSession(c.sid, c.onApproval)
	if err != nil {
		return nil, err
	}
	c.addCleanup(cancel)
	return open, nil
}
