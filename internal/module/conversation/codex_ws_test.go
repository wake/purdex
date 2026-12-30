package conversation

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func (e *env) connectAt(provider, id string) *wsClient {
	e.t.Helper()
	url := "ws" + strings.TrimPrefix(e.server().URL, "http") + "/ws/conversations/" + provider + "/" + id
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(e.t, err)
	e.t.Cleanup(func() { conn.Close() })
	return &wsClient{t: e.t, conn: conn}
}

func TestCodexWS_SnapshotThenNewRowsThenTheLight(t *testing.T) {
	e, _ := wsEnv(t)
	e.mod.tweak.reresolve, e.mod.tweak.full = time.Hour, time.Hour // only the file and the light can move the stream
	src, p := addCodex(t, e, codexSID)
	src.live(p, "running")
	c := e.connectAt("codex", codexSID)
	f := c.expect("conversation.snapshot")
	assertCodexCaps(t, f.Value)
	assert.Equal(t, "running", headerStatus(t, f))
	c.expect("approvals.snapshot")
	appendRows(t, p, codexTurn(codexSID, "one more thing")...)
	assert.Contains(t, string(c.expect("conversation.changes").Value), "one more thing")
	src.light("waiting")
	assert.Equal(t, "waiting", headerStatus(t, c.expect("conversation.header")))
}

// The rollout is replaced by one of a format that cannot be read: the stream closes and the reconnect is told why.
func TestCodexWS_ARolloutThatBecomesUnreadableClosesTheStream(t *testing.T) {
	e, _ := wsEnv(t)
	_, p := addCodex(t, e, codexSID)
	c := e.connectAt("codex", codexSID)
	c.expect("conversation.snapshot")
	c.expect("approvals.snapshot")
	raw, err := os.ReadFile(p)
	require.NoError(t, err)
	legacy := strings.Replace(string(raw), `"history_mode":"paginated"`, `"history_mode":"legacy"`, 1)
	require.NotEqual(t, string(raw), legacy)
	require.NoError(t, os.WriteFile(p+".new", []byte(legacy), 0o644))
	require.NoError(t, os.Rename(p+".new", p))
	assert.True(t, c.closed(5*time.Second), "the stream stayed open")
	assert.Equal(t, "provider_unsupported", errCode(t, e.get("/ws/conversations/codex/"+codexSID), 404))
}
