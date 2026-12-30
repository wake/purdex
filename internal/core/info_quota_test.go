package core

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

type quotaStub struct {
	stubModule
	status map[string]any
}

func (q *quotaStub) Status() map[string]any { return q.status }

// quota.v1 is announced only while the quota module is mounted AND ready, and the static list is unchanged either way.
func TestHandleInfo_QuotaCapabilityFollowsReadiness(t *testing.T) {
	build := func(stub *quotaStub) *Core {
		c := devicesCore(nil)
		if stub != nil {
			c.AddModule(stub)
		}
		return c
	}
	static := infoOf(t, build(nil))["capabilities"].([]any)
	assert.NotContains(t, static, "quota.v1")

	ready := &quotaStub{stubModule{name: "quota"}, map[string]any{"ready": true, "init_error": ""}}
	assert.Equal(t, append(append([]any{}, static...), "quota.v1"), infoOf(t, build(ready))["capabilities"].([]any))

	broken := &quotaStub{stubModule{name: "quota"}, map[string]any{"ready": false, "init_error": "open quota db: cannot create the file"}}
	assert.NotContains(t, infoOf(t, build(broken))["capabilities"], "quota.v1")
}

// accounts.session.v1 needs the accounts module ready and its conversation records open: without them a conversation
// would silently start on the selected account and the conversation route would answer 404 for everything.
func TestHandleInfo_AccountsSessionCapabilityFollowsReadiness(t *testing.T) {
	build := func(stub *quotaStub) *Core {
		c := devicesCore(nil)
		c.AddModule(stub)
		return c
	}
	ready := &quotaStub{stubModule{name: "accounts"}, map[string]any{"ready": true, "conversations": true}}
	assert.Contains(t, infoOf(t, build(ready))["capabilities"], "accounts.session.v1")
	noRecords := &quotaStub{stubModule{name: "accounts"}, map[string]any{"ready": true, "conversations": false}}
	caps := infoOf(t, build(noRecords))["capabilities"]
	assert.Contains(t, caps, "accounts.v1")
	assert.NotContains(t, caps, "accounts.session.v1")
	off := &quotaStub{stubModule{name: "accounts"}, map[string]any{"ready": false, "conversations": true}}
	assert.NotContains(t, infoOf(t, build(off))["capabilities"], "accounts.session.v1")
}
