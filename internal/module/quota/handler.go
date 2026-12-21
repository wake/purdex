package quota

import (
	"encoding/json"
	"net/http"
	"sort"
)

// GET /api/quota -> {"readings":[...]}. Only the admin token may read it (a device token gets 403: the label is the account email, and no phone screen reads it yet). The readings are the account Claude Code is logged in as now;
// a reading of another account stays in the database and comes back when that account is the one logged in. The quota.changed event
// is a notice with the value {}: readers GET this route.
func (m *Module) handleGet(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(m.body())
}

func (m *Module) body() []byte {
	out := struct {
		Readings []any `json:"readings"`
	}{Readings: []any{}}
	cur, err := m.identity(m.claudeDir())
	m.mu.Lock()
	var keep []string
	if err == nil {
		for k, r := range m.readings {
			if r.Provider == "claude" && r.AccountID == cur.AccountID {
				keep = append(keep, k)
			}
		}
	}
	sort.Strings(keep) // the key is provider/account_id
	for _, k := range keep {
		out.Readings = append(out.Readings, m.readings[k])
	}
	m.mu.Unlock()
	b, _ := json.Marshal(out)
	return b
}
