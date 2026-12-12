package push

import (
	"testing"

	"github.com/wake/purdex/internal/push"
	"github.com/wake/purdex/internal/team"
)

// The module publishes itself as the push half of the remote responders: nobody while no device is registered, somebody once one is.
func TestPushResponders_AnyDeviceOnceOneIsRegistered(t *testing.T) {
	te := newTriggerEnv(t, nil)
	svc, ok := te.mod.core.Registry.Get(team.PushRespondersKey)
	if !ok {
		t.Fatal("the push module did not publish its PushResponders")
	}
	p, ok := svc.(team.PushResponders)
	if !ok {
		t.Fatalf("%T is not a PushResponders", svc)
	}
	if p.AnyDevice() {
		t.Fatal("AnyDevice with no device registered")
	}
	te.register(tokA, "zh-TW", "mlab")
	if !p.AnyDevice() {
		t.Fatal("AnyDevice false with a device registered")
	}
}

// A module that never started (no sender) has nobody to push to, whatever its device cache holds.
func TestPushResponders_NotStartedIsNobody(t *testing.T) {
	m := New()
	m.devices["d"] = push.Device{DeviceID: "d"}
	if m.AnyDevice() {
		t.Fatal("AnyDevice on a module that was never started")
	}
}
