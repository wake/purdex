package quota

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"

	"github.com/wake/purdex/internal/quota"
)

const (
	pollEvery    = 30 * time.Second // how often the poller looks
	askEvery     = 15 * time.Minute // the usual gap between two requests for one account
	minGap       = 5 * time.Minute  // the least gap between two requests, whatever anyone asks
	watchFor     = 15 * time.Minute // GET /api/quota counts as someone watching for this long
	maxRateWait  = 4 * time.Hour
	maxErrorWait = time.Hour
	maxHoldOff   = 24 * time.Hour // the longest Retry-After the sources pass on
)

type slotKey struct{ provider, account string }

// slot is the schedule of one account at one provider; it survives restarts and switching accounts back and forth.
type slot struct {
	nextAt, lastStart time.Time
	backoff           time.Duration
	rejected          string // fingerprint of the token the provider refused
	unsaved           bool   // the last write failed: written again by the next round, or by Stop
}

// restored is a slot read back after a restart. The clock may have been set while the daemon was down, so the stored times are not
// taken at their word: the last request counts as one made just now (five real minutes pass before the next), and the next one is
// never further away than a hold-off can be.
func (s *slot) restored(now time.Time) {
	if !s.lastStart.IsZero() {
		s.lastStart = now
	}
	limit := askEvery
	if s.backoff > 0 {
		limit = maxHoldOff
	}
	if last := now.Add(limit); s.nextAt.After(last) {
		s.nextAt = last
	}
}

// canSend is the one gate in front of every request: the poll timer, refresh=1 and an account switch all end here.
func (s *slot) canSend(now time.Time, fingerprint string) bool {
	return fingerprint != s.rejected && !now.Before(s.earliest())
}

func (s *slot) earliest() time.Time {
	if gap := s.lastStart.Add(minGap); gap.After(s.nextAt) {
		return gap
	}
	return s.nextAt
}

func grow(b, limit time.Duration) time.Duration { return min(max(askEvery, 2*b), limit) }

func (m *Module) wakePoller() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// poll is the one goroutine that reads logins, asks providers and keeps the schedule; slots belong to it alone.
func (m *Module) poll(ctx context.Context, done chan struct{}) {
	defer close(done)
	t := time.NewTicker(m.pollEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-m.wake:
		}
		m.pollRound(ctx)
	}
}

// watched: someone read the quota lately. An open /ws/host-events does not count, phones and idle apps hold one all day.
func (m *Module) watched(now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.lastGet.IsZero() && now.Sub(m.lastGet) < watchFor
}

func (m *Module) saveSlot(k slotKey, s *slot) error {
	err := m.store.PutSlot(k, *s)
	s.unsaved = err != nil
	if err != nil {
		log.Printf("[quota] schedule write: %v", err)
	}
	return err
}

// saveSlots writes the slots whose last write failed. Only the poller calls it, or Stop once the poller is gone.
func (m *Module) saveSlots() {
	for k, s := range m.slots {
		if s.unsaved {
			_ = m.saveSlot(k, s)
		}
	}
}

// pollRound looks at every source once, one after the other, so at most one request is out. Nobody watching: no login is read.
func (m *Module) pollRound(ctx context.Context) {
	m.saveSlots()
	now := m.now()
	if !m.watched(now) {
		return
	}
	m.mu.Lock()
	refresh := m.refresh
	m.refresh = false
	m.mu.Unlock()
	if refresh {
		for _, s := range m.slots {
			if now.Sub(s.lastStart) >= minGap && !(s.backoff > 0 && now.Before(s.nextAt)) {
				s.nextAt = now
			}
		}
	}
	for _, src := range m.allSources() {
		if ctx.Err() != nil {
			return
		}
		m.pollSource(ctx, src, m.now())
	}
}

// account asks a source who is logged in and keeps the answer for GET; a different answer than last time is announced, since what
// GET shows changed even if no number did. When the source cannot tell, the last answer stands.
func (m *Module) account(src quota.Source) (quota.Identity, error) {
	id, err := src.Account()
	if errors.Is(err, quota.ErrNoLogin) {
		id = quota.Identity{}
	} else if err != nil {
		return id, err
	}
	m.mu.Lock()
	prev, ok := m.cur[src.Key()]
	m.cur[src.Key()] = id.AccountID
	changed := ok && prev != id.AccountID
	m.announce = m.announce || changed
	m.mu.Unlock()
	if changed {
		m.kickWorker()
	}
	return id, err
}

func (m *Module) pollSource(ctx context.Context, src quota.Source, now time.Time) {
	prov, key := src.Provider(), src.Key()
	id, err := m.account(src)
	if err != nil && !errors.Is(err, quota.ErrNoLogin) {
		if since, ok := m.misread[key]; !ok {
			m.misread[key] = now // it may be a file being rewritten
		} else if now.Sub(since) >= pollEvery {
			m.accountUnreadable(src, err, now)
		}
		return
	}
	delete(m.misread, key)
	if err != nil {
		return
	}
	s := m.slotFor(slotKey{prov, id.AccountID})
	if now.Before(s.earliest()) {
		return // no request is due: do not read the login either
	}
	cred, err := src.Credential(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return // Stop cut the read short: that says nothing about the login
		}
		s.nextAt = now.Add(minGap)
		state := "login_unreadable"
		switch {
		case errors.Is(err, quota.ErrExpired):
			state = "login_stale" // the CLI renews it on its next run
			if cred.Fingerprint == s.rejected {
				state = "login_expired" // the server has refused this very token: its date passing changes nothing
			}
		case errors.Is(err, quota.ErrAPIKey):
			state = "api_key"
		}
		m.note(src, state, err)
		if !errors.Is(err, quota.ErrNoLogin) || m.has(prov, id.AccountID) { // no login and no reading: nothing to show
			m.apply(quota.Reading{Provider: prov, AccountID: id.AccountID, Label: id.Label, State: state}, now.UnixMilli())
		}
		return
	}
	// From here on everything is filed under the account the token belongs to, whoever is logged in when the answer comes.
	k := slotKey{prov, cred.AccountID}
	s = m.slotFor(k)
	if !s.canSend(now, cred.Fingerprint) {
		if !now.Before(s.earliest()) {
			s.nextAt = now.Add(minGap) // the refused token is still there: do not read the login every round
		}
		return
	}
	s.lastStart = now
	if m.saveSlot(k, s) != nil {
		return // no request that the schedule does not know about
	}
	r, ferr := src.Fetch(ctx, cred)
	if ferr != nil && ctx.Err() != nil {
		return // Stop: the round ends, the schedule keeps the start
	}
	done := m.now()
	poll := quota.Reading{Provider: prov, AccountID: k.account, Label: cred.Label}
	var he *quota.HTTPError
	switch {
	case ferr == nil:
		poll = r
		poll.Provider, poll.AccountID, poll.Label, poll.State = prov, k.account, cred.Label, "ok"
		poll.At = done.UnixMilli()
		for i := range poll.Windows {
			poll.Windows[i].At = poll.At
		}
		s.backoff, s.rejected, s.nextAt = 0, "", now.Add(askEvery)
	case errors.As(ferr, &he) && (he.Status == 401 || he.Status == 403):
		poll.State, s.rejected, s.nextAt = "login_expired", cred.Fingerprint, now
		if he.Refused != "" {
			s.rejected = he.Refused // the token that was sent, when the source swapped it in itself
		}
	case errors.As(ferr, &he) && he.Status == 429:
		poll.State = "rate_limited"
		if he.HasRetryAfter {
			s.backoff, s.nextAt = he.RetryAfter, now.Add(max(he.RetryAfter, minGap))
		} else {
			s.backoff = grow(s.backoff, maxRateWait)
			s.nextAt = now.Add(s.backoff)
		}
	default:
		poll.State = "error"
		s.backoff = grow(s.backoff, maxErrorWait)
		s.nextAt = now.Add(s.backoff)
	}
	m.note(src, poll.State, ferr)
	_ = m.saveSlot(k, s)
	m.apply(poll, now.UnixMilli())
}

// accountUnreadable marks the reading of the account that was logged in last, the one GET goes on showing. The next request is due as
// soon as the file reads again; a hold-off stands, and so do the five minutes.
func (m *Module) accountUnreadable(src quota.Source, err error, now time.Time) {
	const state = "login_unreadable"
	prov := src.Provider()
	m.note(src, state, err)
	m.mu.Lock()
	account := m.cur[src.Key()]
	m.mu.Unlock()
	if !m.has(prov, account) {
		return
	}
	k := slotKey{prov, account}
	if s := m.slotFor(k); s.backoff == 0 && s.nextAt.After(now) {
		s.nextAt = now
		_ = m.saveSlot(k, s) // a failed write is made again by the next round
	}
	m.apply(quota.Reading{Provider: prov, AccountID: account, State: state}, now.UnixMilli())
}

// note logs what a source's last look came to, when that changed. The sources' errors name a class or a status, never a token.
func (m *Module) note(src quota.Source, state string, err error) {
	key, prov := src.Key(), src.Provider()
	if key != prov && !m.fixed[key] {
		prov += "/" + filepath.Base(strings.TrimPrefix(key, prov+":")) // an added account: the last part of its directory
	}
	what := ""
	if err != nil {
		what = state + " (" + strings.TrimPrefix(err.Error(), "quota: ") + ")"
	}
	if m.noted[key] == what {
		return
	}
	m.noted[key] = what
	if what == "" {
		what = "ok again"
	}
	log.Printf("[quota] %s: %s", prov, what)
}

func (m *Module) has(prov, account string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.readings[prov+"/"+account]
	return ok
}

func (m *Module) slotFor(k slotKey) *slot {
	s, ok := m.slots[k]
	if !ok {
		s = &slot{}
		m.slots[k] = s
	}
	return s
}

// apply folds a poll's reading into the stored one; the worker writes and announces it.
func (m *Module) apply(poll quota.Reading, startedAt int64) {
	key := poll.Provider + "/" + poll.AccountID
	now := m.now().UnixMilli()
	m.mu.Lock()
	old, exists := m.readings[key]
	res := quota.MergePoll(old, poll, startedAt)
	m.readings[key] = res
	_, queued := m.dirty[key]
	switch {
	case !exists || !quota.Same(old, res):
		m.dirty[key] = true
	case res.At != old.At && !queued && now-m.lastWrite[key] >= atOnlyEvery.Milliseconds():
		m.dirty[key] = false
	}
	m.mu.Unlock()
	m.kickWorker()
}

func (m *Module) kickWorker() {
	select {
	case m.kick <- struct{}{}:
	default:
	}
}
