package nex

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"
)

// backendModule is a Module wired to a real broadcaster (what broadcastBackend needs and no more).
func backendModule(t *testing.T) (*Module, *core.EventsBroadcaster) {
	t.Helper()
	ev := core.NewEventsBroadcaster()
	return &Module{core: &core.Core{Events: ev, BootID: "boot-1"}, logf: discardLogf}, ev
}

// backendValue is the decoded Value of a conversation.backend frame.
type backendValue struct {
	Provider    string `json:"provider"`
	SessionID   string `json:"session_id"`
	Backend     string `json:"backend"`
	ExecutionID string `json:"execution_id"`
	TmuxSession string `json:"tmux_session"`
	Cause       string `json:"cause"`
}

func nextBackend(t *testing.T, sub *core.EventSubscriber) (core.HostEvent, backendValue, map[string]any) {
	t.Helper()
	ev, _ := nextFrame(t, sub)
	return decodeBackend(t, ev)
}

func decodeBackend(t *testing.T, ev core.HostEvent) (core.HostEvent, backendValue, map[string]any) {
	t.Helper()
	require.Equal(t, "conversation.backend", ev.Type)
	var v backendValue
	require.NoError(t, json.Unmarshal([]byte(ev.Value), &v))
	var raw map[string]any
	require.NoError(t, json.Unmarshal([]byte(ev.Value), &raw))
	return ev, v, raw
}

func TestBackendEvent_Fields(t *testing.T) {
	m, events := backendModule(t)
	sub := events.AddTestSubscriberWith(core.FeatureNexV1)
	m.broadcastBackend("sid-1", "execution", "exc_1", "code1", "handoff")
	m.broadcastBackend("sid-1", "terminal", "exc_1", "", "manual_resume")

	ev, v, _ := nextBackend(t, sub)
	assert.Equal(t, "code1", ev.Session)
	assert.Equal(t, "boot-1", ev.Epoch)
	assert.Equal(t, uint64(1), ev.Seq)
	assert.Equal(t, backendValue{"claude", "sid-1", "execution", "exc_1", "code1", "handoff"}, v)

	ev, v, raw := nextBackend(t, sub)
	assert.Equal(t, uint64(2), ev.Seq)
	assert.Equal(t, backendValue{"claude", "sid-1", "terminal", "exc_1", "", "manual_resume"}, v)
	assert.Len(t, raw, 6, "every key is there, tmux_session included when empty")
}

func TestBackendEvent_OnlyNexV1Subscribers(t *testing.T) {
	m, events := backendModule(t)
	plain := events.AddTestSubscriber()
	m.broadcastBackend("sid-1", "terminal", "exc_1", "code1", "takeback")
	noFrame(t, plain, 50*time.Millisecond)
}

func TestBackendEvent_ConcurrentSeqOrdered(t *testing.T) {
	m, events := backendModule(t)
	sub := events.AddTestSubscriberWith(core.FeatureNexV1) // 1024-frame queue
	const n = 50
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.broadcastBackend("sid-1", "terminal", "exc_1", "code1", "takeback")
		}()
	}
	wg.Wait()
	for want := uint64(1); want <= n; want++ {
		ev, _ := nextFrame(t, sub)
		require.Equal(t, want, ev.Seq, "received in seq order, no gap")
	}
}

func TestBackendEvent_NoSessionIDOrNoCore(t *testing.T) {
	m, events := backendModule(t)
	sub := events.AddTestSubscriberWith(core.FeatureNexV1)
	m.broadcastBackend("", "terminal", "exc_1", "code1", "takeback")
	noFrame(t, sub, 50*time.Millisecond)

	assert.NotPanics(t, func() {
		(&Module{logf: discardLogf}).broadcastBackend("sid-1", "terminal", "e", "c", "takeback")
		(&Module{core: &core.Core{}, logf: discardLogf}).broadcastBackend("sid-1", "terminal", "e", "c", "takeback")
	})
}

// The capability reaches /api/info from the REAL module: core reads the module's Name() and its Status()["ready"], and core's own
// test uses a stub named "nex", which cannot tell whether the real one provides them.
func TestBackendEvent_CapabilityIsAnnouncedByTheRealModule(t *testing.T) {
	f := newMountFixture(t)
	c := f.m.core
	c.AddModule(f.m)
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var body struct{ Capabilities []string }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Contains(t, body.Capabilities, "conversation.backend.v1")
}
