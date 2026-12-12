package push

import "github.com/wake/purdex/internal/team"

// The push half of the team module's remote responders (lead-team spec §6.6 step 1): with the push side up and a device
// registered, an ask is opened even when no client holds a WebSocket — the push tells the phone, and the phone answers the row.

var _ team.PushResponders = (*Module)(nil)

// AnyDevice implements team.PushResponders. False while the push side is not started (or stopped) or no device is registered.
func (m *Module) AnyDevice() bool {
	if m.sender.Load() == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.devices) > 0
}
