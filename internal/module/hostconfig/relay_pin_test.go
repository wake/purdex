package hostconfig

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// relayItems pulls `relay.items` out of the whole-document GET.
func relayItems(t *testing.T, m *Module) string {
	t.Helper()
	rr := serve(m, http.MethodGet, "/api/hostconfig", "")
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	var doc map[string]struct {
		Items json.RawMessage `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &doc))
	return string(doc["relay"].Items)
}

// Auto relay is retired (spec 2026-12-27 §3): the three switch keys are accepted and type-checked, and nothing answers or
// stores them. oldRelayRow is a row written before that.
const oldRelayRow = `{"self_solo":true,"self_lead":true,"member_auto":true,"spawn_resource_check":true,"prompt_write":"x"}`

func TestRelayPin_AnOldRowReadsWithoutTheRetiredKeys(t *testing.T) {
	m := newTestModule(t)
	putRow(t, m, KeyRelay, oldRelayRow)

	sw, err := m.RelaySwitches()
	require.NoError(t, err)
	assert.True(t, sw.SpawnResourceCheck, "spawn_resource_check is not retired")

	assert.JSONEq(t, `{"spawn_resource_check":true,"prompt_write":"x"}`, relayItems(t, m))
}

func TestRelayPin_NeverWrittenIsEmpty(t *testing.T) {
	m := newTestModule(t)
	assert.Equal(t, `{}`, relayItems(t, m))
	sw, err := m.RelaySwitches()
	require.NoError(t, err)
	assert.Equal(t, RelaySwitches{}, sw)
}

// An older App writes the three keys back: accepted, not stored.
func TestRelayPin_PutDropsTheRetiredKeys(t *testing.T) {
	m := newTestModule(t)
	rr := serve(m, http.MethodPut, "/api/hostconfig/relay", `{"items":{"self_solo":true,"self_lead":true,"member_auto":true,"prompt_write":"hello"},"baseRevision":0}`)
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	assert.JSONEq(t, `{"items":{"prompt_write":"hello"},"revision":1}`, rr.Body.String())

	e, err := m.store.Get(KeyRelay)
	require.NoError(t, err)
	assert.JSONEq(t, `{"prompt_write":"hello"}`, string(e.Value))
}

// The revision is checked before the content: a stale write that is also invalid is a 409 carrying the current copy,
// and the stored row stays as it was.
func TestRelayPin_AStaleInvalidPutIs409(t *testing.T) {
	m := newTestModule(t)
	putRow(t, m, KeyRelay, oldRelayRow)

	rr := serve(m, http.MethodPut, "/api/hostconfig/relay", `{"items":{"self_solo":"yes","bogus":1},"baseRevision":0}`)
	require.Equal(t, http.StatusConflict, rr.Code, rr.Body.String())
	assert.JSONEq(t, `{"items":{"spawn_resource_check":true,"prompt_write":"x"},"revision":1}`, rr.Body.String())

	e, err := m.store.Get(KeyRelay)
	require.NoError(t, err)
	assert.Equal(t, oldRelayRow, string(e.Value))
	assert.Equal(t, int64(1), e.Revision)
}

func TestRelayPin_PutValidationUnchanged(t *testing.T) {
	m := newTestModule(t)
	for _, body := range []string{
		`{"items":{"self_solo":"yes"},"baseRevision":0}`,
		`{"items":{"member_auto":null},"baseRevision":0}`,
		`{"items":{"bogus":true},"baseRevision":0}`,
	} {
		assert.Equal(t, http.StatusBadRequest, serve(m, http.MethodPut, "/api/hostconfig/relay", body).Code, body)
	}
}
