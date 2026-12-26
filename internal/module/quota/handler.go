package quota

import (
	"encoding/json"
	"net/http"
	"sort"
)

// GET /api/quota -> {"readings":[...]}. Only the admin token may read it (a device token gets 403: the label is the
// account email, and no phone screen reads it yet). The readings are the accounts the host is logged in as now, one per provider;
// a reading of another account stays in the database and comes back when that account is the one logged in. The quota.changed event
// is a notice with the value {}: readers GET this route.
// refresh=1 asks the poller to ask again early (it still keeps its own limits); the readings in hand come back at once.
func (m *Module) handleGet(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	m.lastGet = m.now()
	m.refresh = m.refresh || (m.ready && r.URL.Query().Get("refresh") == "1")
	m.mu.Unlock()
	m.wakePoller()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(m.body())
}

func (m *Module) body() []byte {
	out := struct {
		Readings []any `json:"readings"`
	}{Readings: []any{}}
	srcs := m.allSources()
	for _, src := range srcs {
		_, _ = m.account(src)
	}
	m.mu.Lock()
	live := map[string]bool{}
	for _, src := range srcs {
		live[src.Key()] = true
	}
	for k := range m.cur {
		if !live[k] {
			delete(m.cur, k) // a removed account's source is gone
		}
	}
	shown := map[string]bool{} // provider/account_id of every source's current login
	for _, src := range srcs {
		shown[src.Provider()+"/"+m.cur[src.Key()]] = true
	}
	var keep []string
	for k, r := range m.readings {
		if shown[r.Provider+"/"+r.AccountID] {
			keep = append(keep, k)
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
