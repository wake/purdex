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

// Auto relay is retired (spec 2026-12-27 §3): the three switches always read off, whatever is stored.
func TestRelayPin_StoredTrueReadsOff(t *testing.T) {
	m := newTestModule(t)
	putRow(t, m, KeyRelay, `{"self_solo":true,"self_lead":true,"member_auto":true,"spawn_resource_check":true,"prompt_write":"x"}`)

	sw, err := m.RelaySwitches()
	require.NoError(t, err)
	assert.False(t, sw.SelfSolo)
	assert.False(t, sw.SelfLead)
	assert.False(t, sw.MemberAuto)
	assert.True(t, sw.SpawnResourceCheck, "spawn_resource_check is not retired")

	assert.JSONEq(t, `{"self_solo":false,"self_lead":false,"member_auto":false,"spawn_resource_check":true,"prompt_write":"x"}`, relayItems(t, m))
}

func TestRelayPin_NeverWrittenIsAllOff(t *testing.T) {
	m := newTestModule(t)
	assert.Equal(t, `{"self_solo":false,"self_lead":false,"member_auto":false}`, relayItems(t, m))
	sw, err := m.RelaySwitches()
	require.NoError(t, err)
	assert.False(t, sw.SelfSolo || sw.SelfLead || sw.MemberAuto)
}

func TestRelayPin_PutStoresOff(t *testing.T) {
	m := newTestModule(t)
	rr := serve(m, http.MethodPut, "/api/hostconfig/relay", `{"items":{"self_solo":true,"self_lead":true,"member_auto":true,"prompt_write":"hello"},"baseRevision":0}`)
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	assert.JSONEq(t, `{"items":{"self_solo":false,"self_lead":false,"member_auto":false,"prompt_write":"hello"},"revision":1}`, rr.Body.String())

	e, err := m.store.Get(KeyRelay)
	require.NoError(t, err)
	var stored map[string]any
	require.NoError(t, json.Unmarshal(e.Value, &stored))
	assert.Equal(t, false, stored["self_solo"])
	assert.Equal(t, false, stored["self_lead"])
	assert.Equal(t, false, stored["member_auto"])
	assert.Equal(t, "hello", stored["prompt_write"])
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
