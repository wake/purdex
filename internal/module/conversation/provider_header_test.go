package conversation

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
	"github.com/wake/purdex/internal/convmodel/ccnorm"
)

// headerNorm is ccnorm plus what test-header rows set; ccnorm does not know the type and skips them.
type headerNorm struct {
	*ccnorm.Normalizer
	tokens  int64
	sandbox string
}

func (h *headerNorm) Feed(offset int64, line []byte) ([]convmodel.Change, error) {
	var r struct {
		Type    string `json:"type"`
		Tokens  int64  `json:"tokens"`
		Sandbox string `json:"sandbox"`
	}
	if bytes.Contains(line, []byte(`"test-header"`)) && json.Unmarshal(line, &r) == nil && r.Type == "test-header" {
		if r.Tokens != 0 {
			h.tokens = r.Tokens
		}
		if r.Sandbox != "" {
			h.sandbox = r.Sandbox
		}
	}
	return h.Normalizer.Feed(offset, line)
}

func (h *headerNorm) Header() (string, *convmodel.Usage, []convmodel.Queued) {
	title, usage, queued := h.Normalizer.Header()
	if h.tokens != 0 {
		u := convmodel.Usage{}
		if usage != nil {
			u = *usage
		}
		tokens := h.tokens
		u.Context = &convmodel.Context{Tokens: &tokens}
		u.RateLimits = []convmodel.RateLimit{{Kind: "7d", PercentUsed: 12.5}}
		usage = &u
	}
	return title, usage, queued
}

func (h *headerNorm) Settings() *convmodel.Settings {
	if h.sandbox == "" {
		return nil
	}
	return &convmodel.Settings{Sandbox: h.sandbox}
}

func testHeaderRow(tokens int, sandbox string) string {
	return row(obj{"type": "test-header", "tokens": tokens, "sandbox": sandbox})
}

// headerFake is the fake provider with a cache of headerNorms, and its transcript with one set of values.
func headerFake(t *testing.T, e *env) string {
	t.Helper()
	f := addFake(t, e, nil)
	p := e.mod.others["fake"]
	p.cache = convfeed.NewCache(convfeed.CacheOptions{New: func(sid string) convfeed.Normalizer {
		return &headerNorm{Normalizer: ccnorm.New(ccnorm.Options{SessionID: sid})}
	}})
	e.mod.others["fake"] = p
	return f.env.transcript(idleTurns(1) + testHeaderRow(100, "read-only") + "\n")
}

type headerFields struct {
	Usage    *convmodel.Usage    `json:"usage"`
	Settings *convmodel.Settings `json:"settings"`
}

func assertHeaderFields(t *testing.T, what string, got headerFields, tokens int64, sandbox string) {
	t.Helper()
	require.NotNil(t, got.Usage, what)
	require.NotNil(t, got.Usage.Context, what)
	assert.Equal(t, tokens, *got.Usage.Context.Tokens, what)
	assert.Equal(t, []convmodel.RateLimit{{Kind: "7d", PercentUsed: 12.5}}, got.Usage.RateLimits, what)
	assert.Equal(t, &convmodel.Settings{Sandbox: sandbox}, got.Settings, what)
}

func TestProviderHeader_UsageAndSettingsReachHTTP(t *testing.T) {
	e := newEnv(t)
	p := headerFake(t, e)
	var snap struct {
		Conversation headerFields `json:"conversation"`
		Header       headerFields `json:"header"`
		Cursor       string       `json:"cursor"`
	}
	require.NoError(t, json.Unmarshal(e.get(fakeURL).Body.Bytes(), &snap))
	assertHeaderFields(t, "conversation", snap.Conversation, 100, "read-only")
	assertHeaderFields(t, "header", snap.Header, 100, "read-only")

	cursor := snap.Cursor
	for _, step := range []struct {
		row     string
		tokens  int64
		sandbox string
	}{{testHeaderRow(200, ""), 200, "read-only"}, {testHeaderRow(0, "workspace-write"), 200, "workspace-write"}} {
		appendRows(t, p, step.row)
		var inc struct {
			Changes []json.RawMessage `json:"changes"`
			Header  headerFields      `json:"header"`
			Cursor  string            `json:"cursor"`
		}
		w := e.get(fakeURL + "?after=" + cursor)
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &inc))
		require.NotNil(t, inc.Changes, w.Body.String())
		assert.Empty(t, inc.Changes)
		assertHeaderFields(t, "increment", inc.Header, step.tokens, step.sandbox)
		epoch, rev, err := convfeed.ParseCursor(cursor)
		require.NoError(t, err)
		nextEpoch, nextRev, err := convfeed.ParseCursor(inc.Cursor)
		require.NoError(t, err)
		assert.Equal(t, epoch, nextEpoch)
		assert.Equal(t, rev+1, nextRev, "the change moves the revision")
		cursor = inc.Cursor
	}
}

func TestProviderHeader_UsageAndSettingsReachTheWebSocket(t *testing.T) {
	e, _ := wsEnv(t)
	p := headerFake(t, e)
	c := e.connectFake()
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	frame := func(tokens int64, sandbox string) {
		t.Helper()
		var v struct {
			Header headerFields `json:"header"`
		}
		require.NoError(t, json.Unmarshal(c.expect("conversation.header").Value, &v))
		assertHeaderFields(t, "header frame", v.Header, tokens, sandbox)
	}
	appendRows(t, p, testHeaderRow(200, ""))
	frame(200, "read-only")
	appendRows(t, p, testHeaderRow(0, "workspace-write"))
	frame(200, "workspace-write")
}

// headerRaw is the header of a snapshot or header frame, byte for byte.
func headerRaw(t *testing.T, value []byte) string {
	t.Helper()
	var v struct {
		Header json.RawMessage `json:"header"`
	}
	require.NoError(t, json.Unmarshal(value, &v))
	return string(v.Header)
}

func TestProviderHeader_ClaudeShowsNoNewMembers(t *testing.T) {
	e, _ := wsEnv(t)
	p := e.transcript(idleTurns(1))
	e.owners.own = []convfeed.Owner{{TranscriptPath: p, Status: "idle", SeenAt: 1, FrameID: "f1"}}
	body := e.get(claudeURL).Body.String()
	for _, key := range []string{`"settings"`, `"context"`, `"rate_limits"`} {
		assert.NotContains(t, body, key)
	}
	c := e.connect(e.server(), "")
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	appendRows(t, p, `{"type":"custom-title","customTitle":"mine","sessionId":"`+sid+`"}`)
	assert.Equal(t, `{"title":"mine","status":"idle","backend":"terminal","usage":{"model":"claude-opus-5-5","effort":"medium"},"live":true}`,
		headerRaw(t, c.expect("conversation.header").Value))
}
