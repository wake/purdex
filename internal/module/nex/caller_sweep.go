package nex

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/wake/purdex/internal/nexcallers"
	"github.com/wake/purdex/internal/nexcallers/callerdb"
	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/store"
)

const (
	callerSweepEvery    = 5 * time.Second
	callerSweepStopWait = 5 * time.Second
	// callerStopMax is how many executions one sweep or one revocation stops, the ones that fail included.
	callerStopMax = 20
	// callerAuditKept is how long the audit is kept; callerPruneEvery is how often it is looked through, and
	// callerPruneAgain how soon after that has failed.
	callerAuditKept  = 90 * 24 * time.Hour
	callerPruneEvery = time.Hour
	callerPruneAgain = time.Minute
	// callerRevokeTime is how long a revocation goes on stopping things; pdx waits longer for its answer (nexCallerTimeout).
	callerRevokeTime = 20 * time.Second
)

// Why an execution is stopped, in the audit's words.
const (
	stopRevoked = "revoked"
	stopTurn    = "turn_timeout" // that turn only
)

// turnUnconfirmed is in the audit once for a turn that was to be stopped and may still run.
const turnUnconfirmed = "turn_timeout_unconfirmed"

var errUnconfirmed = errors.New("the engine does not say that the turn has stopped")

// callerRun is an execution of a caller that has a turn running or waiting to run.
type callerRun struct {
	exec     store.Execution
	callerID string
	turn     store.Turn // the running one; no ID if there is none
}

// callerOf is the caller a principal of this host names. The whole name has to be one that callerPrincipal makes.
func (m *Module) callerOf(principal string) (id string, ok bool) {
	id, ok = strings.CutPrefix(principal, callerPrincipal(m.opts.Config.HostID, ""))
	return id, ok && nexcallers.ValidID(id)
}

// callerRuns is every callerRun there is, by execution id. With an error there may be more. An idle execution can have a turn that
// waits: the engine took the message and ran out of time before it began. What waits is read first, so that a turn which begins in
// between is not missed.
func (m *Module) callerRuns(ctx context.Context) ([]callerRun, error) {
	lists, cancel := context.WithTimeout(ctx, m.engineOpTimeout)
	defer cancel()
	ids, err := m.sys.turns.ExecutionsWithPendingTurns(lists)
	if err != nil {
		return nil, err
	}
	running, err := m.sys.turns.RunningTurns(lists)
	if err != nil {
		return nil, err
	}
	turns := map[string]store.Turn{}
	for _, t := range running {
		turns[t.ExecutionID] = t
		ids = append(ids, t.ExecutionID)
	}
	slices.Sort(ids)
	var runs []callerRun
	var failed error
	for _, id := range slices.Compact(ids) {
		e, err := m.callerRow(ctx, id)
		if err != nil {
			failed = err
			continue
		}
		if callerID, ok := m.callerOf(e.PrincipalID); ok {
			runs = append(runs, callerRun{e, callerID, turns[id]})
		}
	}
	return runs, failed
}

// callerRow reads one execution. Each has its own time: a slow one does not use up that of those after it.
func (m *Module) callerRow(ctx context.Context, id string) (store.Execution, error) {
	ctx, cancel := context.WithTimeout(ctx, m.engineOpTimeout)
	defer cancel()
	return m.sys.store.Get(ctx, id)
}

// callerStopFor is why a run is to be stopped now, if it is: known says whether there is such a caller.
func callerStopFor(c callerdb.Caller, known bool, turn store.Turn, now time.Time) string {
	switch {
	case !known || c.RevokedAt != 0:
		return stopRevoked
	case turn.ID != "" && now.UnixMilli()-cmp.Or(turn.StartedAt, turn.CreatedAt) > int64(c.MaxTurnSeconds)*1000:
		return stopTurn
	}
	return ""
}

// stopCallerRun does it, and writes it down. It takes the lease from a client of the App that holds one. The caller of this holds
// the lock of the execution: a sweep and a revocation at once would take the lease from each other.
func (m *Module) stopCallerRun(ctx context.Context, run callerRun, name, why string) error {
	id := run.exec.ID
	if caller, ok := m.callerOf(run.exec.PrincipalID); !ok || caller != run.callerID { // whatever chose it: nobody else's is touched
		return errors.New("not a caller's execution")
	}
	if e, err := m.callerRow(ctx, id); err != nil || e.State == store.StateTerminated {
		return err
	}
	err := m.stopLocked(ctx, run, why)
	switch {
	case errors.Is(err, execution.ErrTurnNotLive):
		return nil // it ended by itself
	case err != nil:
		m.logf("nex: caller %s: stopping %s (%s) failed", run.callerID, id, why)
		return err
	}
	m.logf("nex: caller %s: stopped %s (%s)", run.callerID, id, why)
	if !m.auditSoon(func(callerdb.Entry) error { m.recordStop(run, name, why, http.StatusOK); return nil }, callerdb.Entry{}) {
		m.recordStop(run, name, why, http.StatusOK) // refusals have filled the queue: this one is not lost to them
	}
	return nil
}

func (m *Module) recordStop(run callerRun, name, action string, status int) bool {
	err := m.callers.Record(callerdb.Entry{CallerID: run.callerID, CallerName: name, Action: action, ExecutionID: run.exec.ID, Status: status})
	if err != nil {
		m.logf("nex: caller %s: auditing %s: %v", run.callerID, action, err) // the store's errors carry no content
	}
	return err == nil
}

func (m *Module) stopLocked(ctx context.Context, run callerRun, why string) error {
	id := run.exec.ID
	ctl, herr := m.takeControl(ctx, id, "", m.internalPrincipal())
	if herr != nil {
		return fmt.Errorf("no lease: %s", herr.code)
	}
	defer ctl.release()
	if ctx.Err() != nil { // takeControl does not go by it
		return ctx.Err()
	}
	if why == stopTurn {
		_, err := m.interruptExecution(ctx, execution.InterruptRequest{ExecutionID: id, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID, TurnID: run.turn.ID})
		if err != nil && !isLeaseErr(err) && !errors.Is(err, execution.ErrTurnNotLive) {
			return fmt.Errorf("%w: %w", errUnconfirmed, err)
		}
		return err
	}
	return m.terminateExecution(ctx, execution.TerminateRequest{ExecutionID: id, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID})
}

// callerSweep stops what runs too long or belongs to a revoked caller (caller token spec §8.3). It asks the engine each time what
// runs, so a restart of the daemon loses nothing. A turn that does not stop is interrupted each time: ending the execution would not
// do more, as the engine interrupts the turn for that too, and might hit the next one.
type callerSweep struct {
	m      *Module
	ctx    context.Context // ends when the daemon stops, and with it what a revocation does
	cancel context.CancelFunc
	done   chan struct{}
	last   string // the execution it got to, when there were too many

	unconfirmed map[string]bool // the turns that are in the audit as such
	pruned      time.Time
}

func (m *Module) startCallerSweep(parent context.Context) {
	if m.callers == nil || m.sys.turns == nil || m.sys.service == nil {
		return
	}
	ctx, cancel := context.WithCancel(parent)
	s := &callerSweep{m: m, ctx: ctx, cancel: cancel, done: make(chan struct{}), unconfirmed: map[string]bool{}}
	m.sweep = s
	go func() {
		defer close(s.done)
		tick := time.NewTicker(callerSweepEvery)
		defer tick.Stop()
		for {
			s.once(ctx)
			s.prune(ctx)
			select {
			case <-tick.C:
			case <-ctx.Done():
				return
			}
		}
	}()
}

// stopCallerSweep has it begin nothing more, before the engine drains. What it has asked the engine for goes on.
func (m *Module) stopCallerSweep(ctx context.Context) {
	if m.sweep == nil {
		return
	}
	m.sweep.cancel()
	select {
	case <-m.sweep.done:
	case <-ctx.Done():
	case <-time.After(callerSweepStopWait):
	}
}

// once is one sweep. What cannot be read is left alone until the next one.
func (s *callerSweep) once(ctx context.Context) {
	m := s.m
	all, err := m.callers.List()
	if err != nil {
		m.logf("nex: caller sweep: reading the callers failed")
		return
	}
	if len(all) == 0 {
		return
	}
	runs, err := m.callerRuns(ctx)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		m.logf("nex: caller sweep: reading what runs failed")
	} else {
		maps.DeleteFunc(s.unconfirmed, func(turnID string, _ bool) bool {
			return !slices.ContainsFunc(runs, func(r callerRun) bool { return r.turn.ID == turnID })
		})
	}
	// on from where the last one got to, so that some which cannot be stopped do not keep it from the others
	from, _ := slices.BinarySearchFunc(runs, s.last+"\x00", func(r callerRun, id string) int { return cmp.Compare(r.exec.ID, id) })
	now, n := m.callerTime(), 0
	for _, run := range append(slices.Clone(runs[from:]), runs[:from]...) {
		id := run.exec.ID
		c, err := m.callers.Get(run.callerID) // now: it may have been made since
		if err != nil && !errors.Is(err, callerdb.ErrNotFound) {
			m.logf("nex: caller sweep: reading a caller failed")
			continue
		}
		why := callerStopFor(c, err == nil, run.turn, now)
		if why == "" {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		if n++; n > callerStopMax {
			m.logf("nex: caller sweep: more than %d to stop; the rest is for the next one", callerStopMax)
			return
		}
		s.last = id
		unlock, free := m.tryCallerLock(id)
		if !free { // a revocation is at it, which can take long
			continue
		}
		err = m.stopCallerRun(ctx, run, c.Name, why) // it has logged; the next sweep tries again
		unlock()
		if errors.Is(err, errUnconfirmed) && !s.unconfirmed[run.turn.ID] {
			s.unconfirmed[run.turn.ID] = m.recordStop(run, c.Name, turnUnconfirmed, http.StatusGatewayTimeout) // or the next sweep does
		}
	}
}

// prune deletes the old entries of the audit, once an hour. It does one batch at a sweep: a turn may have to be stopped.
func (s *callerSweep) prune(ctx context.Context) {
	now := s.m.callerTime()
	if since := now.Sub(s.pruned); ctx.Err() != nil || since >= 0 && since < callerPruneEvery {
		return
	}
	more, err := s.m.callers.PruneAudit(now.Add(-callerAuditKept))
	switch {
	case err != nil:
		s.pruned = now.Add(callerPruneAgain - callerPruneEvery)
		s.m.logf("nex: deleting old entries of the callers' audit: %v", err) // the store's errors carry no content
	case !more:
		s.pruned = now
	}
}

// revocation is what became of a caller's executions when it was revoked.
type revocation struct {
	Revoked bool     `json:"revoked"` // by this request
	Stopped []string `json:"stopped"`
	Failed  []string `json:"failed"`
	Pending bool     `json:"pending"` // there may be more, which the sweep stops
	Engine  bool     `json:"engine"`  // false: it does not run, so nothing was looked at
}

// stopRevoked stops what a revoked caller has running. It first waits for what is being started (handleTurn): whatever gets the
// caller's lock after that sees the revocation. What is not done in time is for the sweep.
func (m *Module) stopRevoked(c callerdb.Caller) revocation {
	out := revocation{Stopped: []string{}, Failed: []string{}}
	if m.sys.turns == nil || m.sys.service == nil {
		return out
	}
	out.Engine = true
	limit := cmp.Or(m.callerRevokeWait, callerRevokeTime)
	parent := context.Background() // not the request's: it is done even if nobody waits for the answer
	if m.sweep != nil {
		parent = m.sweep.ctx
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	starting, stop := context.WithTimeout(ctx, limit/2)
	defer stop()
	if unlock, err := m.lockCaller(starting, c.ID); err == nil {
		unlock()
	} else {
		out.Pending = true
	}
	reading, stopReading := context.WithTimeout(ctx, limit/4) // what has been read by then is stopped
	defer stopReading()
	runs, err := m.callerRuns(reading)
	runs = slices.DeleteFunc(runs, func(r callerRun) bool { return r.callerID != c.ID })
	if err != nil || len(runs) > callerStopMax {
		out.Pending = true
		runs = runs[:min(len(runs), callerStopMax)]
	}
	type result struct {
		id  string
		err error
	}
	results, left := make(chan result, len(runs)), map[string]bool{}
	for _, run := range runs {
		left[run.exec.ID] = true
		go func() {
			unlock, err := m.lockCaller(ctx, run.exec.ID)
			if err == nil {
				err = m.stopCallerRun(ctx, run, c.Name, stopRevoked)
				unlock()
			}
			results <- result{run.exec.ID, err}
		}()
	}
	for len(left) > 0 {
		select {
		case r := <-results:
			delete(left, r.id)
			if r.err != nil {
				out.Failed = append(out.Failed, r.id)
			} else {
				out.Stopped = append(out.Stopped, r.id)
			}
		case <-ctx.Done():
			for id := range left {
				out.Failed = append(out.Failed, id)
			}
			left = nil
		}
	}
	slices.Sort(out.Stopped)
	slices.Sort(out.Failed)
	return out
}
