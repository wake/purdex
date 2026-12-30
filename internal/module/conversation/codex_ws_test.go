package conversation

import (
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
