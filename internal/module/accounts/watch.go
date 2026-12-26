package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/quota"
)

const loginWindow = 20 * time.Minute

// watch looks at a new account every m.every until its login is complete, the window is over or the module stops. A login that
// is not done in time is kept: it may still be done later, and List shows it as logged out.
func (m *Module) watch(acc accounts.Account, name, tmuxID, instance string) {
	ctx, cancel := context.WithTimeout(m.ctx, loginWindow)
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer cancel()
		t := time.NewTicker(m.every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if cur, ok, err := m.find(acc.Provider, acc.ID); err == nil && ok && cur.LoggedIn && m.credentialReadable(ctx, cur) {
					m.loginDone(ctx, cur, name, tmuxID, instance)
					return
				}
			}
		}
	}()
}

// credentialReadable: the identity is written before the credential, so a login is only done when both can be read. An expired one
// counts: it is there.
func (m *Module) credentialReadable(ctx context.Context, a accounts.Account) bool {
	var err error
	if a.Provider == "claude" {
		_, err = quota.NewClaude(m.home, a.Dir, m.hostID(), m.keychain).Credential(ctx)
	} else {
		_, err = quota.NewCodex(a.Dir, m.hostID()).Credential(ctx)
	}
	return err == nil || errors.Is(err, quota.ErrExpired)
}

func (m *Module) hostID() string {
	m.core.CfgMu.RLock()
	defer m.core.CfgMu.RUnlock()
	return m.core.Cfg.HostID
}

// loginDone announces the login, or, when it is an account the host already has, ends the login session and removes the new
// directory (the session first: it holds the directory as its config).
func (m *Module) loginDone(ctx context.Context, a accounts.Account, name, tmuxID, instance string) {
	cr := m.session()
	if cr == nil {
		return
	}
	unlock, err := cr.LockCreates(ctx) // the keeper is chosen and this one removed under one hold: a DELETE cannot take the keeper in between
	if err != nil {
		return
	}
	defer unlock()
	list, err := m.store.List()
	if err != nil {
		return
	}
	dup := ""
	for _, o := range list { // the keeper is the default, else the lowest id, and only one whose login is whole
		if o.Provider == a.Provider && o.ID != a.ID && (o.ID == "default" || o.ID < a.ID) && o.LoggedIn && o.AccountID == a.AccountID &&
			m.credentialReadable(ctx, o) {
			dup = o.Provider + "/" + o.ID
			break
		}
	}
	if dup == "" {
		log.Printf("[accounts] login done %s/%s", a.Provider, a.ID)
		m.changed("{}")
		return
	}
	if _, err := m.tx.KillSessionIfInstance(tmuxID, instance); err != nil || !m.sessionGone(ctx, name) {
		log.Printf("[accounts] login session of %s/%s not ended; the duplicate stays", a.Provider, a.ID) // never a live session on a removed directory
		return
	}
	if err := m.store.Remove(a.Provider, a.ID); err != nil {
		log.Printf("[accounts] duplicate %s/%s not removed", a.Provider, a.ID)
		return
	}
	log.Printf("[accounts] login %s/%s was a duplicate", a.Provider, a.ID)
	b, _ := json.Marshal(map[string]string{"duplicate_of": dup})
	m.changed(string(b))
}
