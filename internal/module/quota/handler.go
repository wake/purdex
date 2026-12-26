package quota

import (
	"encoding/json"
	"net/http"
	"sort"

	"github.com/wake/purdex/internal/quota"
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
		Readings []quota.Reading   `json:"readings"`
		Sessions map[string]string `json:"sessions"`
	}{Readings: []quota.Reading{}, Sessions: map[string]string{}}
	srcs := m.allSources()
	picked := map[string]string{} // provider -> the source key of the host's selected account
	for _, src := range srcs {
		if p := src.Provider(); picked[p] == "" && m.fixed[src.Key()] {
			picked[p] = src.Key()
		}
		if m.selected != nil {
			if dir := m.selected(src.Provider()); dir != "" && src.Key() == src.Provider()+":"+dir {
				picked[src.Provider()] = src.Key()
			}
		}
	}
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
		r := m.readings[k]
		r.Selected = m.cur[picked[r.Provider]] == r.AccountID && picked[r.Provider] != ""
		out.Readings = append(out.Readings, r)
	}
	m.mu.Unlock()
	if m.store != nil {
		if s, err := m.store.Sessions(m.now().UnixMilli()-48*60*60*1000, maxSessions); err == nil {
			out.Sessions = s
		}
	}
	b, _ := json.Marshal(out)
	return b
}
