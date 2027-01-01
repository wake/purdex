package nex

import (
	"cmp"
	"context"
	"errors"
	"fmt"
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
	// callerStopTries is how often a turn is interrupted in vain before its execution is ended.
	callerStopTries = 3
	// callerRevokeTime is how long a revocation takes at most; pdx waits 30 seconds for its answer.
	callerRevokeTime = 20 * time.Second
)

// Why an execution is stopped, in the audit's words.
const (
	stopRevoked     = "revoked"
	stopTurn        = "turn_timeout"            // that turn only
	stopTurnByForce = "turn_timeout_terminated" // the whole execution: the turn could not be interrupted
)

var errNotAsked = errors.New("the engine was not asked")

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
	ctx, cancel := context.WithTimeout(ctx, m.engineOpTimeout)
	defer cancel()
	ids, err := m.sys.turns.ExecutionsWithPendingTurns(ctx)
	if err != nil {
		return nil, err
	}
	running, err := m.sys.turns.RunningTurns(ctx)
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
		e, err := m.sys.store.Get(ctx, id)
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

// stopCallerRun does it, and writes it down. It takes the lease from a client of the App that holds one. A sweep and a revocation
// that come to the same execution do so one after the other: they would take the lease from each other.
func (m *Module) stopCallerRun(ctx context.Context, run callerRun, name, why string) error {
	id := run.exec.ID
	if caller, ok := m.callerOf(run.exec.PrincipalID); !ok || caller != run.callerID { // whatever chose it: nobody else's is touched
		return errors.New("not a caller's execution")
	}
	unlock, err := m.lockCaller(ctx, id)
	if err != nil {
		return err
	}
	defer unlock()
	if e, err := m.sys.store.Get(ctx, id); err != nil {
		return fmt.Errorf("%w: %w", errNotAsked, err)
	} else if e.State == store.StateTerminated {
		return nil
	}
	err = m.stopLocked(ctx, run, why)
	switch {
	case errors.Is(err, execution.ErrTurnNotLive):
		return nil // it ended by itself
	case err != nil:
		m.logf("nex: caller %s: stopping %s (%s) failed", run.callerID, id, why)
		return err
	}
	m.logf("nex: caller %s: stopped %s (%s)", run.callerID, id, why)
	m.auditSoon(m.callers.Record, callerdb.Entry{CallerID: run.callerID, CallerName: name, Action: why, ExecutionID: id, Status: http.StatusOK})
	return nil
}

func (m *Module) stopLocked(ctx context.Context, run callerRun, why string) error {
	id := run.exec.ID
	ctl, herr := m.takeControl(ctx, id, "", m.internalPrincipal())
	if herr != nil {
		return fmt.Errorf("%w: %s", errNotAsked, herr.code)
	}
	defer ctl.release()
	if ctx.Err() != nil { // takeControl does not go by it
		return ctx.Err()
	}
	var err error
	if why == stopTurn {
		_, err = m.interruptExecution(ctx, execution.InterruptRequest{ExecutionID: id, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID, TurnID: run.turn.ID})
	} else {
		if why == stopTurnByForce { // the engine ends whatever runs, so look again now that we have control
			turns, err := m.sys.turns.RunningTurns(ctx)
			if err != nil {
				return err
			}
			if !slices.ContainsFunc(turns, func(t store.Turn) bool { return t.ID == run.turn.ID }) {
				return execution.ErrTurnNotLive
			}
		}
		err = m.terminateExecution(ctx, execution.TerminateRequest{ExecutionID: id, LeaseID: ctl.LeaseID, PrincipalID: ctl.PrincipalID})
	}
	if isLeaseErr(err) {
		return fmt.Errorf("%w: %w", errNotAsked, err)
	}
	return err
}

// callerSweep stops what runs too long or belongs to a revoked caller (caller token spec §8.3). It asks the engine each time what
// runs, so a restart of the daemon loses nothing but the count of tries.
type callerSweep struct {
	m      *Module
	cancel context.CancelFunc
	done   chan struct{}
	last   string               // the execution it got to, when there were too many
	tries  map[string]stopTries // by execution
}

type stopTries struct {
	turnID string
	n      int
}

func (m *Module) startCallerSweep() {
	if m.callers == nil || m.sys.turns == nil || m.sys.service == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &callerSweep{m: m, cancel: cancel, done: make(chan struct{}), tries: map[string]stopTries{}}
	m.sweep = s
	go func() {
		defer close(s.done)
		tick := time.NewTicker(callerSweepEvery)
		defer tick.Stop()
		for {
			s.once(ctx)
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
	}
	if err == nil { // only of what still runs
		tries := map[string]stopTries{}
		for _, run := range runs {
			if t, there := s.tries[run.exec.ID]; there {
				tries[run.exec.ID] = t
			}
		}
		s.tries = tries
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
		t := stopTries{run.turn.ID, 0}
		if before := s.tries[id]; before.turnID == t.turnID {
			t.n = before.n
		}
		if why == stopTurn && t.n >= callerStopTries {
			why = stopTurnByForce
		}
		err = m.stopCallerRun(ctx, run, c.Name, why)
		switch {
		case err == nil:
			delete(s.tries, id)
		case why == stopTurn && !errors.Is(err, errNotAsked):
			t.n++
			s.tries[id] = t
		}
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
func (m *Module) stopRevoked(ctx context.Context, c callerdb.Caller) revocation {
	out := revocation{Stopped: []string{}, Failed: []string{}}
	if m.sys.turns == nil || m.sys.service == nil {
		return out
	}
	out.Engine = true
	limit := cmp.Or(m.callerRevokeWait, callerRevokeTime)
	ctx, cancel := detachedContext(ctx, limit)
	defer cancel()
	starting, stop := context.WithTimeout(ctx, limit/2)
	defer stop()
	if unlock, err := m.lockCaller(starting, c.ID); err == nil {
		unlock()
	} else {
		out.Pending = true
	}
	runs, err := m.callerRuns(ctx)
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
		go func() { results <- result{run.exec.ID, m.stopCallerRun(ctx, run, c.Name, stopRevoked)} }()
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
