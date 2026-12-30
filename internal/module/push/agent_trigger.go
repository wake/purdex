package push

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/push"
	"github.com/wake/purdex/internal/reads"
	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/workbooklines"
	"github.com/wake/purdex/internal/workbooksettings"
)

// The agent-event trigger (push spec §5.2): the agent module's live tmux hook frames, through the gate, to the phones.

// waitingHold is how long a `waiting` event waits before its duplicate check (rule 8): the hook_ask `opened` of the
// same question comes through the team feed, which is not ordered with the agent hub.
const waitingHold = 2 * time.Second

// maxHolds bounds the waiting events held at once; one beyond it is pushed at once, without the duplicate check
// (a possible duplicate is better than a lost "your agent is waiting").
const maxHolds = 256

// onNotify runs on the agent hub's subscriber goroutine for this module, never under the emitter's lock. It must not
// wait: the hold is a timer, not a sleep.
func (m *Module) onNotify(ev agent.NotifyEvent) {
	snd := m.sender.Load()
	if snd == nil {
		return
	}
	arrival := m.asks.Now()               // the start of this event's window for rule 8
	windowEnd := arrival.Add(waitingHold) // its end is fixed now: a timer that runs late does not widen the window
	in := AgentEvent{
		AgentType: ev.Event.AgentType, SessionCode: ev.SessionCode, SessionName: ev.SessionName, SessionID: ev.SessionID,
		EventName: ev.Event.RawEventName, Status: ev.Event.Status, BroadcastTs: ev.Event.BroadcastTs,
		Silent: ev.Event.Detail["notification_silent"] == true, ErrorString: jsString(ev.Event.Detail["error"]),
	}
	content := push.AgentInput{SessionCode: ev.SessionCode, SessionID: ev.SessionID, SessionName: ev.SessionName, EventName: ev.Event.RawEventName, Detail: ev.Event.Detail,
		EventCursor: reads.Cursor{Epoch: ev.Event.Epoch, Seq: ev.Event.Seq}}
	if l := ev.Event.NotifyLabel; l != nil { // the daemon's label, the same one the event carried to the Apps (spec §3.4)
		content.Label = *l
	}
	// Team membership (badge spec §3.1) is read once for the event, before the device loop. A read error is "unknown"
	// (member spec R4): the gate treats the session as not a member (rule 4a does not drop it) and the payload does not
	// announce it either.
	member, err := m.memberOf(ev.SessionID, ev.Event.Status)
	if err != nil && !errors.Is(err, errMembershipBusy) { // a stall is logged once, by the read that started it
		log.Printf("[push] could not read the team membership of %s: %v (treated as not a member)", ev.SessionCode, err)
	}
	in.Member = member && err == nil
	content.Member = member && err == nil
	// Rules 0-7 first, for every frame: freshness (rule 0) records a probe's or sweep's newer timestamp too, so an older
	// frame that arrives late is not pushed behind it. Rule 9 (there is something to say) comes last, as in the spec.
	// Rule 4′ (PA-1 §4.2): a person at the computer gets no phone push; else an older App's window that shows the session.
	recipients := m.gate.Decide(in, m.snapshot(), func(code string) bool { return m.presence.AtComputer() || m.presence.ShowsCode(code) })
	if len(recipients) == 0 {
		return
	}
	if _, has := push.AgentContent(content, "en"); !has {
		return
	}
	// A proxy subagent's Stop ends a tool the pane's main agent runs, not the task: the main agent's own Stop says that.
	// It went through the gate above (freshness and the error debounce record it); only the send is suppressed, and no
	// workbook hold starts. Its waiting events still push: a stuck proxy needs a person.
	if ev.FromProxy {
		switch ev.Event.RawEventName {
		case "PdxStop", "Stop", "PdxStopFailure", "StopFailure":
			return
		}
	}
	ids := make([]string, len(recipients))
	for i, d := range recipients {
		ids[i] = d.DeviceID
	}
	// The sender of this run, not whatever is current when a hold ends: a held event of a run that was stopped must not
	// be delivered by the next run (enqueueing onto a stopped sender is harmless).
	sendWith := func(base push.AgentInput) {
		// The holds (rule 8's 2 s, the workbook's push_wait_s) sit between the gate and here: the person may have come
		// back since. Checked again right before the enqueue, with no side effect (rule 7 already ran at arrival).
		if m.presence.AtComputer() {
			return
		}
		// The holds (rule 8's 2 s, the workbook's push_wait_s) sit between the gate and here: the person may have come
		// back since. Checked again right before the enqueue, with no side effect (rule 7 already ran at arrival).
		snd.Enqueue(Job{DeviceIDs: ids, Make: func(d push.Device) (push.Content, bool) {
			c := base
			c.HostLabel = d.HostLabel
			return push.AgentContent(c, d.Locale)
		}})
	}
	send := func() { sendWith(content) }
	if in.Status != "waiting" {
		// A Stop push is held for the session workbook's line of that turn (plan WB-3), when there is a workbook to ask.
		if m.holdForWorkbook(ev, content, sendWith) {
			return
		}
		send()
		return
	}
	// Rule 8: a waiting event is held, then dropped if an AskUserQuestion of the same session was open at any moment
	// between its arrival and arrival + 2 s: that is the question this event is about, and it already pushed.
	// An ask that was opened and answered before the event arrived does not hide it.
	if !m.holds.after(m.holdFor, func() {
		if !m.asks.Overlaps(ev.SessionID, ev.SessionName, arrival, windowEnd) {
			// a Stop whose reply asks the person something comes as `waiting` too: it waits for its workbook line as well
			if !m.holdForWorkbook(ev, content, sendWith) {
				send()
			}
		}
	}) {
		send()
	}
}

// memberOf is whether the Claude Code session is a team member (team.MembershipReader). No session id, or a frame the gate
// drops by status anyway (rule 1: only waiting, idle and error can push), is not asked. No reader (no team module) means no
// teams: not a member. The reader is looked up each time, so start order does not matter.
//
// The read is a SQLite query with no deadline of its own (up to busy_timeout per statement), and this runs on the notify
// hub's subscriber goroutine, which has a 64-event queue and drops past it. So it is bounded like the tmux session read:
// at most one outstanding, and an event waits at most membershipBudget; a read that is late, or still outstanding from an
// earlier event, is an error ("unknown": treated as not a member, not announced; member spec R4).
func (m *Module) memberOf(sessionID, status string) (bool, error) {
	if sessionID == "" || (status != "waiting" && status != "idle" && status != "error") {
		return false, nil
	}
	read := m.membership
	if read == nil {
		if m.core == nil || m.core.Registry == nil {
			return false, nil
		}
		svc, ok := m.core.Registry.Get(team.MembershipReaderKey)
		if !ok {
			return false, nil
		}
		r, ok := svc.(team.MembershipReader)
		if !ok {
			return false, nil
		}
		read = r.Membership
	}
	budget := m.memBudget
	if budget <= 0 {
		budget = membershipBudget
	}
	if !m.memBusy.CompareAndSwap(false, true) {
		return false, errMembershipBusy
	}
	type result struct {
		member bool
		err    error
	}
	ch := make(chan result, 1)
	go func() {
		member, err := read(sessionID)
		m.memBusy.Store(false)
		ch <- result{member, err}
	}()
	select {
	case r := <-ch:
		return r.member, r.err
	case <-time.After(budget):
		return false, errMembershipSlow
	}
}

// membershipBudget is how long one agent event waits for the team store's membership answer.
const membershipBudget = 250 * time.Millisecond

var (
	errMembershipBusy = errors.New("the previous membership read has not returned")
	errMembershipSlow = errors.New("the membership read took too long")
)

// jsString mirrors the Mac's String(detail.error, defaulting to an empty text): "" for nothing, the text for a string,
// a printed value otherwise.
func jsString(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	default:
		return fmt.Sprint(t)
	}
}

// holdTimer is what a hold needs of a timer.
type holdTimer interface{ Stop() bool }

// holdSet is the timers of waiting events being held; stopAll cancels them at Stop.
type holdSet struct {
	mu      sync.Mutex
	timers  map[holdTimer]struct{}
	timerFn func(d time.Duration, fn func()) holdTimer // a test seam: nil = a real time.AfterFunc
	stopped bool
}

// after runs fn after d on its own goroutine. False when it cannot hold (at the cap, or stopped): the caller decides.
func (h *holdSet) after(d time.Duration, fn func()) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.stopped || len(h.timers) >= maxHolds {
		return false
	}
	if h.timers == nil {
		h.timers = map[holdTimer]struct{}{}
	}
	var t holdTimer
	mk := h.timerFn
	if mk == nil {
		mk = func(d time.Duration, fn func()) holdTimer { return time.AfterFunc(d, fn) }
	}
	t = mk(d, func() {
		h.mu.Lock()
		delete(h.timers, t)
		stopped := h.stopped
		h.mu.Unlock()
		if !stopped {
			fn()
		}
	})
	h.timers[t] = struct{}{}
	return true
}

func (h *holdSet) reset() {
	h.mu.Lock()
	h.stopped = false
	h.mu.Unlock()
}

func (h *holdSet) stopAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.stopped = true
	for t := range h.timers {
		t.Stop()
	}
	h.timers = nil
}

// maxWBHolds bounds the Stop pushes held for the workbook at once; one beyond it goes out at once, as today.
const maxWBHolds = 256

// holdForWorkbook holds a Stop / StopFailure push for the workbook's line of that turn: false (the caller sends now)
// for any other event, with no wait configured, with no workbook in the registry (looked up now, so start order does not
// matter), at the cap, or once the module is stopping. The hold is a goroutine of the wbHolds set; it sends with the line,
// or without it when the line does not come (deadline, a failed entry), and sends nothing once the module is stopped.
func (m *Module) holdForWorkbook(ev agent.NotifyEvent, content push.AgentInput, sendWith func(push.AgentInput)) bool {
	name := push.NormalizeEventName(ev.Event.RawEventName)
	if name != "Stop" && name != "StopFailure" {
		return false
	}
	wait := m.workbookWait()
	if wait <= 0 {
		return false
	}
	lines := m.workbookLines()
	if lines == nil {
		return false
	}
	sid := ev.SessionID
	since := ev.Event.ArrivedAt // the hook's arrival in ms, the turn end's At and so the entry's turn_at; not the later send
	if since == 0 {             // not a hook's frame
		since = ev.Event.BroadcastTs / int64(time.Millisecond)
	}
	return m.wbHolds.start(func(ctx context.Context) {
		line, ok := lines.Await(ctx, sid, since, time.Now().Add(wait))
		if ctx.Err() != nil {
			return // stopped: nothing is enqueued
		}
		c := content
		if ok {
			c.Workbook = &push.WorkbookLine{Thing: line.Thing, Push: line.Push, ConvKey: line.ConvKey, EntryID: line.EntryID}
		}
		sendWith(c)
	})
}

// workbookWait is the host setting push_wait_s as a duration; 0 (no hold) without the setting or when it cannot be read.
func (m *Module) workbookWait() time.Duration {
	if m.wbWait != nil {
		return m.wbWait()
	}
	if m.core == nil || m.core.Registry == nil {
		return 0
	}
	svc, ok := m.core.Registry.Get(workbooksettings.Key)
	if !ok {
		return 0
	}
	r, ok := svc.(workbooksettings.Reader)
	if !ok {
		return 0
	}
	s, err := r.WorkbookSettings()
	if err != nil {
		return 0
	}
	return time.Duration(s.PushWaitS) * time.Second
}

// workbookLines is the workbook module's waiter, or nil when there is none (yet).
func (m *Module) workbookLines() workbooklines.Lines {
	if m.wbLines != nil {
		return m.wbLines()
	}
	if m.core == nil || m.core.Registry == nil {
		return nil
	}
	svc, ok := m.core.Registry.Get(workbooklines.Key)
	if !ok {
		return nil
	}
	l, _ := svc.(workbooklines.Lines)
	return l
}

// wbHolds is the set of goroutines holding Stop pushes for the workbook. Admission and stop are linearised by mu, so no
// goroutine starts after stop() has begun waiting, and none outlives stop().
type wbHoldSet struct {
	mu      sync.Mutex
	stopped bool
	n       int
	ctx     context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

// reset opens the set for a new run (Start).
func (h *wbHoldSet) reset() {
	h.mu.Lock()
	h.stopped, h.n = false, 0
	h.ctx, h.cancel = context.WithCancel(context.Background())
	h.mu.Unlock()
}

// start runs fn on its own goroutine; false when stopped, never opened, or at the cap.
func (h *wbHoldSet) start(fn func(ctx context.Context)) bool {
	h.mu.Lock()
	if h.stopped || h.ctx == nil || h.n >= maxWBHolds {
		h.mu.Unlock()
		return false
	}
	h.n++
	h.wg.Add(1)
	ctx := h.ctx
	h.mu.Unlock()
	go func() {
		defer func() {
			h.mu.Lock()
			h.n--
			h.mu.Unlock()
			h.wg.Done()
		}()
		fn(ctx)
	}()
	return true
}

// stop cancels every hold and waits for them: nothing is enqueued by a hold after it returns.
func (h *wbHoldSet) stop() {
	h.mu.Lock()
	h.stopped = true
	cancel := h.cancel
	h.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	h.wg.Wait()
}
