package team

import (
	"encoding/json"
	"testing"
)

// The relay quota's wire shapes that are left (#2062, retired in phase 7). Mutation gate: rename a json key → red.
func TestWireQuota_JSONShapes(t *testing.T) {
	for _, c := range []struct {
		name string
		v    any
		want string
	}{
		{"numbers", RelayQuota{SelfLeft: 3, MemberPoolLeft: 1}, `{"self_left":3,"member_pool_left":1,"rev":0}`},
		{"numbers with a version", RelayQuota{SelfLeft: 1, Rev: 7}, `{"self_left":1,"member_pool_left":0,"rev":7}`},
		{"unattended view with none live: [] not null", UnattendedView{Quotas: []SessionQuota{}}, `{"on":false,"since":0,"changed_at":0,"approved":[],"truncated":false,"quotas":[],"log":[]}`},
		{"session row", SessionQuota{SessionID: "s", RootSessionID: "r", Address: "a/_abc123", IsLead: true, RelayQuota: RelayQuota{SelfLeft: 2}},
			`{"session_id":"s","root_session_id":"r","address":"a/_abc123","is_lead":true,"self_left":2,"member_pool_left":0,"rev":0}`},
		{"unattended view whose quotas could not be read: null, never absent", UnattendedView{}, `{"on":false,"since":0,"changed_at":0,"approved":[],"truncated":false,"quotas":null,"log":[]}`},
	} {
		raw, err := json.Marshal(c.v)
		if err != nil {
			t.Fatal(err)
		}
		if string(raw) != c.want {
			t.Errorf("%s: %s, want %s", c.name, raw, c.want)
		}
	}
}
