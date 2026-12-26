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

// accounts.session.v1 comes with accounts.v1 and goes with it.
func TestHandleInfo_AccountsSessionCapabilityFollowsReadiness(t *testing.T) {
	build := func(stub *quotaStub) *Core {
		c := devicesCore(nil)
		c.AddModule(stub)
		return c
	}
	ready := &quotaStub{stubModule{name: "accounts"}, map[string]any{"ready": true}}
	assert.Contains(t, infoOf(t, build(ready))["capabilities"], "accounts.session.v1")
	off := &quotaStub{stubModule{name: "accounts"}, map[string]any{"ready": false}}
	assert.NotContains(t, infoOf(t, build(off))["capabilities"], "accounts.session.v1")
}
